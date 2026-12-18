// ==UserScript==
// @name          No Ads Twitch (Experimental)
// @namespace     TwitchAdSolutions-VAFT
// @version       1.22.10
// @description   Experimental No Ads Twitch userscript; active development, use at your own risk
// @author        zurgzurg05
// @license       MIT
// @downloadURL   https://raw.githubusercontent.com/zurgzurg05/legendary-spork/main/No-Ads-Twitch.user.js
// @updateURL     https://raw.githubusercontent.com/zurgzurg05/legendary-spork/main/No-Ads-Twitch.user.js
// @inject-into   page
// @match         *://*.twitch.tv/*
// @run-at        document-start
// @grant         none
// ==/UserScript==
/*
 * VAFT maintenance build 1.22.10
 *
 * Runtime layout:
 *   1. Page hooks and player recovery run in the Twitch page context.
 *   2. The embedded worker bundle runs in a separate DedicatedWorkerGlobalScope.
 *   3. Messages bridge fetch/header data and player recovery between those contexts.
 *
 * Shared config and runtime helpers are serialized once into each injected worker
 * bundle. Page and worker retain separate state, but use the same helper definitions.
 *
 * Safety rules:
 *   - Fail open to Twitch's original response if playlist rewriting throws.
 *   - Do not substitute a backup unless it has usable live segments.
 *   - Do not replay stale recovery segments during an all-ad break.
 *   - Keep Source discovery checks playlist-only; never download/decode backup video.
 */
(() => {
  "use strict";
  // Debug output remains enabled by default for troubleshooting. Set
  // localStorage.twitchAdSolutions_debug = "false" and reload to quiet it.
  var pageDebugEnabled = true;
  try {
    const debugSetting = localStorage.getItem("twitchAdSolutions_debug");
    if (debugSetting !== null) {
      pageDebugEnabled = debugSetting !== "false" && debugSetting !== "0";
    }
  } catch {
  }
  function createDebugLogger(isEnabled) {
    return function debugLog(...args) {
      if (!isEnabled()) return;
      if (args.length === 1 && typeof args[0] === "function") {
        try {
          const message = args[0]();
          args = Array.isArray(message) ? message : [message];
        } catch {
          return;
        }
      }
      if (typeof args[0] === "string") {
        args[0] = args[0].replace(/^\[AD DEBUG\]\s*/, "");
      }
      console.log("[AD DEBUG]", ...args);
    };
  }
  var debugLog = createDebugLogger(() => pageDebugEnabled);
  // ---------------------------------------------------------------------------
  // Shared/page runtime helpers
  var MS_PER_SECOND = 1e3;
  var PLAYER_LOOKUP_WARNING_MS = 10 * MS_PER_SECOND;
  var GQL_FETCH_TIMEOUT_MS = 5 * MS_PER_SECOND;
  // ---------------------------------------------------------------------------
  // src/shared/hook.ts
  function installHook(target, key, fn, label, logFn) {
    try {
      target[key] = fn;
    } catch {
    }
    if (target[key] !== fn) {
      try {
        const desc = Object.getOwnPropertyDescriptor(target, key);
        if (desc?.configurable) {
          Object.defineProperty(target, key, {
            value: fn,
            writable: true,
            configurable: true,
            enumerable: desc.enumerable
          });
        }
      } catch {
      }
    }
    let hooked = false;
    try {
      hooked = target[key] === fn;
    } catch {
    }
    if (!hooked) {
      if (typeof logFn === "function") {
        logFn("Could not hook " + label + ": the browser or another extension does not let it be replaced");
      }
    }
    return hooked;
  }

  // src/page/twitch.ts
  function findReactNodes(root, constraints) {
    const found = constraints.map(() => null);
    let remaining = constraints.length;
    function visit(fiber) {
      const stateNode = fiber.stateNode;
      if (stateNode) {
        for (let i = 0; i < constraints.length; i++) {
          if (!found[i] && constraints[i](stateNode)) {
            found[i] = stateNode;
            if (--remaining === 0) return true;
          }
        }
      }
      for (let node = fiber.child; node; node = node.sibling) {
        if (visit(node)) return true;
      }
      return false;
    }
    visit(root);
    return found;
  }
  function findReactNode(root, constraint) {
    return findReactNodes(root, [constraint])[0];
  }
  var cachedRootNode = null;
  var cachedContainerKey = null;
  function findReactRootNode() {
    let reactRootNode = null;
    if (!cachedRootNode) {
      cachedRootNode = document.querySelector("#root");
    }
    const rootNode = cachedRootNode;
    if (rootNode && rootNode._reactRootContainer && rootNode._reactRootContainer._internalRoot && rootNode._reactRootContainer._internalRoot.current) {
      reactRootNode = rootNode._reactRootContainer._internalRoot.current;
    }
    if (reactRootNode == null && rootNode != null) {
      cachedContainerKey ??= Object.keys(rootNode).find((x) => x.startsWith("__reactContainer") || x.startsWith("__reactFiber")) ?? null;
      if (cachedContainerKey != null) {
        reactRootNode = rootNode[cachedContainerKey];
      }
    }
    return reactRootNode;
  }
  var firstPlayerNullAt = 0;
  var loggedNoPlayer = false;
  var firstStateNullAt = 0;
  var loggedNoState = false;
  function getPlayerAndState() {
    const reactRootNode = findReactRootNode();
    if (!reactRootNode) {
      return null;
    }
    let [player, playerState] = findReactNodes(reactRootNode, [
      (node) => node.setPlayerActive && node.props && node.props.mediaPlayerInstance,
      (node) => node.setSrc && node.setInitialPlaybackSettings
    ]);
    player = player && player.props && player.props.mediaPlayerInstance ? player.props.mediaPlayerInstance : null;
    if (player?.playerInstance) {
      player = player.playerInstance;
    }
    if (!player) {
      player = findReactNode(
        reactRootNode,
        (node) => node.getHTMLVideoElement && node.getBufferDuration && node.core?.state
      );
    }
    const playerStateFallback = !playerState ? findReactNode(reactRootNode, (node) => node.setSrc && node.setStreamManagerNode && !node.getHTMLVideoElement) : null;
    const playerStateFallback2 = !playerState && !playerStateFallback ? findReactNode(reactRootNode, (node) => node.state?.videoPlayerInstance?.playerMode !== void 0)?.state?.videoPlayerInstance : null;
    const finalPlayerState = playerState || playerStateFallback || playerStateFallback2;
    if (!player) {
      if (!firstPlayerNullAt) firstPlayerNullAt = Date.now();
      if (!loggedNoPlayer && Date.now() - firstPlayerNullAt > PLAYER_LOOKUP_WARNING_MS) {
        loggedNoPlayer = true;
        debugLog(
          "Player not found for 10s+ — Twitch may have renamed setPlayerActive/mediaPlayerInstance"
        );
      }
    } else {
      firstPlayerNullAt = 0;
    }
    if (!finalPlayerState) {
      if (!firstStateNullAt) firstStateNullAt = Date.now();
      if (!loggedNoState && Date.now() - firstStateNullAt > PLAYER_LOOKUP_WARNING_MS) {
        loggedNoState = true;
        debugLog(
          "Player state not found for 10s+ — Twitch may have renamed setSrc/setInitialPlaybackSettings"
        );
      }
    } else {
      firstStateNullAt = 0;
    }
    return {
      player,
      state: finalPlayerState
    };
  }
  function getPlayerVideoElement() {
    const videos = document.getElementsByTagName("video");
    for (let i = 0; i < videos.length; i++) {
      if (!videos[i].dataset.tasAdHidden) {
        return videos[i];
      }
    }
    return null;
  }

  // Shared config is serialized into the isolated worker bundle from this single source.
  // src/shared/config.ts
  function defaultSharedConfig(debugLogs = true) {
    return {
      ReloadPlayerAfterAd: true,
      EarlyReloadPollThreshold: 3,
      // Twitch's player polls the playlist about every 2s
      PinBackupPlayerType: true,
      PreferLowQualityBackup: true,
      // Use the regular stream shown beside the ad as the sole 360p fallback.
      // If it is unavailable or ad-laden, continue directly to Source candidates.
      PictureByPictureBackup: true,
      // Twitch can return different ad behavior for signed-in and signed-out backup sessions.
      SignedOutBackupTokens: true,
      // Probe Twitch Android-platform variants as additional independent backup sessions.
      AndroidBackups: true,
      // Optional PlayStation app client variant; isolated and self-disabling if Twitch rejects it.
      Ps4Backup: true,
      // When every backup of one token kind has ads, probe the other kind in the same search.
      SwitchBackupLogin: true,
      // Independently control background discovery of signed-in Source sessions.
      WarmSignedInBackupPool: true,
      // Background Source discovery should stop making requests while this tab is hidden.
      PageHidden: false,
      // Keep a backup's ad session briefly; after 60s, replace one stale session at a time.
      KeepBackupSessions: true,
      StaggeredBackupSessions: true,
      // Users report fewer loading circles than with stripping in place (no MediaSource mixing).
      BackupSwapFirst: true,
      // Off: Twitch may fingerprint the always-complete beacon pattern while still answering 200
      // This is a hypothesis; successful responses do not rule out beacon fingerprinting.
      DisableAdSpoofing: true,
      // Use the soft reload path to avoid the desktop black-screen/play-icon state; a MediaSource
      // flush is only needed after segment stripping.
      SoftReloadNoStrip: true,
      ForceAccessTokenPlayerType: "popout",
      DebugLogs: debugLogs,
      ClientID: "kimne78kx3ncx6brgo4mv6wki5h1ko",
      GQLDeviceID: null,
      AuthorizationHeader: void 0,
      ClientIntegrityHeader: null,
      ClientVersion: null,
      ClientSession: null
    };
  }
  function loginLabel(signedOut, separator = " ") {
    return signedOut ? "signed" + separator + "out" : "signed" + separator + "in";
  }
  var GQL_HEADER_RELAYS = [
    { headers: ["Client-ID"], field: "ClientID", key: "UpdateClientId" },
    { headers: ["X-Device-Id", "Device-ID"], field: "GQLDeviceID", key: "UpdateDeviceId" },
    { headers: ["Client-Version"], field: "ClientVersion", key: "UpdateClientVersion" },
    { headers: ["Client-Session-Id"], field: "ClientSession", key: "UpdateClientSession" },
    { headers: ["Client-Integrity"], field: "ClientIntegrityHeader", key: "UpdateClientIntegrityHeader" },
    { headers: ["Authorization"], field: "AuthorizationHeader", key: "UpdateAuthorizationHeader" }
  ];
  function pickSharedConfig(source) {
    const config = defaultSharedConfig(pageDebugEnabled);
    for (const key of Object.keys(config)) {
      config[key] = source[key];
    }
    return config;
  }

  // src/page/stall.ts
  var ESCALATE_AFTER_FIXES = 3;
  function createStallLadder() {
    return { frozenTicks: 0, fixAttempts: 0, reloadUsed: false };
  }
  function resetStallLadder(ladder) {
    ladder.frozenTicks = 0;
    ladder.fixAttempts = 0;
    ladder.reloadUsed = false;
  }
  function stallTick(ladder, observation, frozenTicksToFix, reloadCap) {
    if (observation === "hold") {
      return { action: "none", capped: false };
    }
    if (observation === "healthy") {
      resetStallLadder(ladder);
      return { action: "none", capped: false };
    }
    ladder.frozenTicks++;
    if (ladder.frozenTicks < frozenTicksToFix) {
      return { action: "none", capped: false };
    }
    ladder.frozenTicks = 0;
    ladder.fixAttempts++;
    const wouldEscalate = ladder.fixAttempts >= ESCALATE_AFTER_FIXES;
    if (wouldEscalate && (!reloadCap || !ladder.reloadUsed)) {
      ladder.fixAttempts = 0;
      ladder.reloadUsed = true;
      return { action: "reload", capped: false };
    }
    return { action: "pause-play", capped: wouldEscalate };
  }

  // src/page/state.ts
  function createPageState() {
    return {
      ...defaultSharedConfig(pageDebugEnabled),
      RecoverFromSilentMute: true,
      DisablePostBreakWedge: false,
      DisableReloadCap: false,
      DriftCorrectionRate: 1.1,
      PlayerBufferingDelay: 600,
      PlayerBufferingSameStateCount: 3,
      // Above ~0.5s a pause/play fix makes Twitch's playback monitor snap to "buffered region
      // 0.04…", and each fix degrades currentTime further.
      PlayerBufferingDangerZone: 0.5,
      PlayerBufferingMinRepeatDelay: 8e3
    };
  }
  var state = createPageState();
  var runtime = {
    isActivelyStrippingAds: false,
    localStorageHookFailed: false,
    playerForMonitoringBuffering: null
  };
  var playerBufferState = {
    channelName: null,
    hasStreamStarted: false,
    position: 0,
    bufferedPosition: 0,
    bufferDuration: 0,
    stall: createStallLadder(),
    lastFixTime: 0,
    isLive: true,
    lastBackupSwitchAt: 0,
    lastReloadAt: 0,
    userPauseIntent: false,
    loggedPauseIntent: false,
    scriptPausedAt: 0,
    lastUserPauseGestureAt: 0,
    unintendedPauseSince: 0,
    lastAutoResumeAttemptAt: 0,
    autoResumeAttempts: 0,
    inAdBreak: false,
    pipBackupWatch: null,
    vaftEverUnmuted: false,
    hasHadData: false,
    adStall: { phase: "idle" },
    wedgeWasInAdBreak: false,
    wedge: { phase: "disarmed" }
  };

  // src/page/drift.ts
  var CHECK_INTERVAL_MS = 500;
  var SAFETY_TIMEOUT_MS = 3e4;
  var CAUGHT_UP_S = 1;
  var catchup = null;
  function cancelDriftCorrection() {
    if (!catchup) return;
    const { element, interval, timeout } = catchup;
    catchup = null;
    clearInterval(interval);
    clearTimeout(timeout);
    try {
      element.playbackRate = 1;
    } catch {
    }
    try {
      const current = getPlayerVideoElement();
      if (current && current !== element && current.playbackRate === state.DriftCorrectionRate) {
        current.playbackRate = 1;
      }
    } catch {
    }
  }
  function startDriftCorrection(videoElement) {
    if (state.DriftCorrectionRate <= 1) return;
    cancelDriftCorrection();
    videoElement.playbackRate = state.DriftCorrectionRate;
    debugLog("Drift correction: catching up at " + state.DriftCorrectionRate + "x");
    const interval = setInterval(() => {
      try {
        const vid = getPlayerVideoElement();
        if (vid && vid.buffered.length > 0) {
          if (vid.buffered.end(vid.buffered.length - 1) - vid.currentTime <= CAUGHT_UP_S) {
            debugLog("Drift correction complete — resumed normal playback speed");
            cancelDriftCorrection();
          }
        }
      } catch {
        cancelDriftCorrection();
      }
    }, CHECK_INTERVAL_MS);
    const timeout = setTimeout(cancelDriftCorrection, SAFETY_TIMEOUT_MS);
    catchup = { element: videoElement, interval, timeout };
  }

  // src/page/workers.ts
  var twitchWorkers = [];
  function postTwitchWorkerMessage(key, value) {
    const message = { key, value };
    for (let i = twitchWorkers.length - 1; i >= 0; i--) {
      const worker = twitchWorkers[i];
      try {
        worker.postMessage(message);
      } catch (error) {
        // A worker may have been terminated during a player replacement. A failed
        // relay must never break the page's intercepted fetch or header capture.
        twitchWorkers.splice(i, 1);
        debugLog("Dropped an unavailable Twitch worker during message relay: " + (error?.message || error));
      }
    }
  }

  // src/page/mask.ts
  function maskAsNative(fn, name) {
    try {
      Object.defineProperty(fn, "toString", {
        value: () => "function " + name + "() { [native code] }",
        writable: true,
        configurable: true
      });
    } catch {
    }
    return fn;
  }

  // src/page/storage.ts
  var PRESERVED_PLAYER_SETTINGS = [
    { key: "video-quality", restoreEmpty: false },
    { key: "video-muted", restoreEmpty: false },
    { key: "volume", restoreEmpty: false },
    { key: "lowLatencyModeEnabled", restoreEmpty: true },
    { key: "persistenceEnabled", restoreEmpty: true }
    // Mini Player
  ];
  function onContentLoaded() {
    if (document.getElementById("seventv-extension")) {
      debugLog(
        "Warning: 7TV extension detected — may cause black screen or buffering issues. If you experience problems, try disabling 7TV."
      );
    }
    let wasVideoPlaying = false;
    const visibilityChange = () => {
      const video = getPlayerVideoElement();
      if (!video) return;
      if (document.hidden) {
        wasVideoPlaying = !video.paused && !video.ended;
        return;
      }
      if (!playerBufferState.hasStreamStarted) {
        playerBufferState.hasStreamStarted = true;
      }
      if (wasVideoPlaying && !playerBufferState.userPauseIntent && !video.ended && video.paused) {
        video.play()?.catch?.(() => {
        });
      }
    };
    document.addEventListener("visibilitychange", visibilityChange);
    try {
      const cachedValues = /* @__PURE__ */ new Map();
      const targetStorage = window.localStorage;
      const storagePrototype = Object.getPrototypeOf(targetStorage);
      for (const { key } of PRESERVED_PLAYER_SETTINGS) {
        cachedValues.set(key, targetStorage.getItem(key));
      }
      const realSetItem = storagePrototype.setItem;
      const setItemHook = maskAsNative(function(key, value) {
        if (this === targetStorage && cachedValues.has(key)) {
          cachedValues.set(key, value);
        }
        return realSetItem.apply(this, arguments);
      }, "setItem");
      const realGetItem = storagePrototype.getItem;
      const getItemHook = maskAsNative(function(key) {
        if (this === targetStorage && cachedValues.has(key)) {
          return cachedValues.get(key);
        }
        return realGetItem.apply(this, arguments);
      }, "getItem");
      const setHooked = installHook(storagePrototype, "setItem", setItemHook, "Storage.prototype.setItem", debugLog);
      const getHooked = installHook(storagePrototype, "getItem", getItemHook, "Storage.prototype.getItem", debugLog);
      if (!setHooked || !getHooked) {
        runtime.localStorageHookFailed = true;
      }

    } catch (err) {
      debugLog("localStorageHooks failed " + err);
      runtime.localStorageHookFailed = true;
    }
  }
  var flagOverrides = [
    {
      key: "preferLowQualityBackup",
      when: "false",
      field: "PreferLowQualityBackup",
      message: "PreferLowQualityBackup disabled via localStorage — Source candidates only, no picture-by-picture fallback"
    },
    {
      key: "pictureByPictureBackup",
      when: "false",
      field: "PictureByPictureBackup",
      message: "PictureByPictureBackup disabled via localStorage — no picture-by-picture low-quality backup"
    },
    {
      key: "signedOutBackupTokens",
      when: "false",
      field: "SignedOutBackupTokens",
      message: "SignedOutBackupTokens disabled via localStorage — backup tokens use the page login"
    },
    {
      key: "ps4Backup",
      when: "false",
      field: "Ps4Backup",
      message: "Ps4Backup disabled via localStorage — the PlayStation-app backup variant is not requested"
    },
    {
      key: "androidBackups",
      when: "false",
      field: "AndroidBackups",
      message: "AndroidBackups disabled via localStorage — Android-platform backup variants are not requested"
    },
    {
      key: "switchBackupLogin",
      when: "false",
      field: "SwitchBackupLogin",
      message: "SwitchBackupLogin disabled via localStorage — backup searches stay with their initial token kind"
    },
    {
      key: "warmSignedInBackupPool",
      when: "false",
      field: "WarmSignedInBackupPool",
      message: "WarmSignedInBackupPool disabled via localStorage — background discovery will not pre-warm signed-in Source sessions"
    },
    {
      key: "keepBackupSessions",
      when: "false",
      field: "KeepBackupSessions",
      message: "KeepBackupSessions disabled via localStorage — ad-laden backup sessions are refreshed on each search"
    },
    {
      key: "staggeredBackupSessions",
      when: "false",
      field: "StaggeredBackupSessions",
      message: "StaggeredBackupSessions disabled via localStorage — old ad-laden backup sessions may be refreshed together"
    },
    {
      key: "backupSwapFirst",
      when: "false",
      field: "BackupSwapFirst",
      message: "BackupSwapFirst disabled via localStorage — using sticky CSAI path (strip on native stream)"
    },
    {
      key: "disableAdSpoofing",
      when: "false",
      field: "DisableAdSpoofing",
      message: "AdSpoofing enabled via localStorage opt-in — firing GQL ad-tracking beacons on ad detect"
    },
    {
      key: "recoverFromSilentMute",
      when: "false",
      field: "RecoverFromSilentMute",
      message: "RecoverFromSilentMute disabled via localStorage — hard-reload backstop respects already-muted state, mid-session manual mutes preserved across reloads"
    },
    {
      key: "softReloadNoStrip",
      when: "false",
      field: "SoftReloadNoStrip",
      message: "SoftReloadNoStrip disabled via localStorage — post-ad reload always hard, even on no-strip CSAI breaks"
    },
    {
      key: "disablePostBreakWedge",
      when: "true",
      field: "DisablePostBreakWedge",
      message: "Post-break video-wedge recovery DISABLED via localStorage — audio-alive/video-frozen after a break will not be auto-recovered"
    }
  ];
  function readSetting(key) {
    return localStorage.getItem("twitchAdSolutions_" + key);
  }
  function readBoolSetting(key) {
    const value = readSetting(key);
    return value === null ? null : value === "true";
  }
  function readNonNegativeSetting(key, parse) {
    const value = parse(readSetting(key) ?? "");
    return !Number.isNaN(value) && value >= 0 ? value : null;
  }
  function loadLocalStorageConfig() {
    try {
      state.ReloadPlayerAfterAd = readBoolSetting("reloadPlayerAfterAd") ?? state.ReloadPlayerAfterAd;
      state.DisableReloadCap = readBoolSetting("disableReloadCap") ?? state.DisableReloadCap;
      state.DriftCorrectionRate = readNonNegativeSetting("driftCorrectionRate", parseFloat) ?? state.DriftCorrectionRate;
      state.EarlyReloadPollThreshold = readNonNegativeSetting("earlyReloadPollThreshold", (v) => parseInt(v, 10)) ?? state.EarlyReloadPollThreshold;
      state.ForceAccessTokenPlayerType = readSetting("playerType") ?? state.ForceAccessTokenPlayerType;
      state.PinBackupPlayerType = readBoolSetting("pinBackupPlayerType") ?? state.PinBackupPlayerType;
      for (const { key, when, field, message } of flagOverrides) {
        if (readSetting(key) === when) {
          state[field] = when === "true";
          debugLog("" + message);
        }
      }
      if (readSetting("hideAdOverlay") === "true") {
        const style = document.createElement("style");
        style.textContent = ".tas-adblock-overlay { display: none !important; }";
        (document.head || document.documentElement).appendChild(style);
      }
    } catch {
    }
  }

  // src/page/player.ts
  var isAppleTouchDevice = (function() {
    try {
      const p = navigator.platform || "";
      if (/^(iPhone|iPad|iPod)/.test(p)) return true;
      return p === "MacIntel" && (navigator.maxTouchPoints || 0) > 1;
    } catch {
      return false;
    }
  })();
  var iosSoftReload = isAppleTouchDevice && (function() {
    try {
      return localStorage.getItem("twitchAdSolutions_iosSoftReload") !== "false";
    } catch {
      return true;
    }
  })();
  var SCRIPT_PAUSE_RETRY_MS = 1e4;
  function liveLatency(video) {
    try {
      if (video.seekable && video.seekable.length > 0) {
        const seekableEnd = video.seekable.end(video.seekable.length - 1);
        if (Number.isFinite(seekableEnd)) {
          const latency = Math.max(0, seekableEnd - video.currentTime);
          if (latency < 3600) {
            return latency;
          }
        }
      }
    } catch {
    }
    return null;
  }
  function doTwitchPlayerTask(task, reloadKind) {
    const playerAndState = getPlayerAndState();
    if (!playerAndState) {
      debugLog("Could not find react root");
      return "not-done";
    }
    const player = playerAndState.player;
    const playerState = playerAndState.state;
    if (!player) {
      debugLog("Could not find player");
      return "not-done";
    }
    if (!playerState) {
      debugLog("Could not find player state");
      return "not-done";
    }
    const wasPaused = player.isPaused() || player.core?.paused;
    if (wasPaused) {
      if (playerBufferState.userPauseIntent) {
        if (!playerBufferState.loggedPauseIntent) {
          playerBufferState.loggedPauseIntent = true;
          debugLog("Respecting user pause intent — skipping auto-resume");
        }
        return "not-done";
      }
      if (playerBufferState.scriptPausedAt && Date.now() - playerBufferState.scriptPausedAt < SCRIPT_PAUSE_RETRY_MS) {
        try {
          player.play()?.catch?.(() => {
          });
        } catch {
        }
      }
      return "not-done";
    }
    playerBufferState.scriptPausedAt = 0;
    playerBufferState.lastFixTime = Date.now();
    playerBufferState.stall.frozenTicks = 0;
    if (task === "pausePlay") {
      player.pause();
      player.play()?.catch?.(() => {
      });
      playerBufferState.scriptPausedAt = Date.now();
      return "done";
    }
    if (document.pictureInPictureElement) {
      player.pause();
      player.play()?.catch?.(() => {
      });
      debugLog("Downgraded reload to pause/play to preserve PiP");
      return "not-done";
    }
    const video = player.getHTMLVideoElement?.();
    if (reloadKind !== "codec-swap" && video && video.readyState >= 3 && !video.paused && !video.ended) {
      const latencySec = liveLatency(video);
      if (latencySec === null) {
        debugLog("Latency unknown (seekable unavailable) — proceeding with reload");
      } else if (latencySec > 7) {
        debugLog(
          "Player playing but " + latencySec.toFixed(1) + "s behind live — proceeding with reload to reset latency"
        );
      } else {
        debugLog(
          "Skipping reload — player healthy (readyState=" + video.readyState + ", playing, latency=" + latencySec.toFixed(1) + "s)"
        );
        return "skipped-healthy";
      }
    }
    const savedSettings = /* @__PURE__ */ new Map();
    try {
      for (const { key } of PRESERVED_PLAYER_SETTINGS) {
        savedSettings.set(key, localStorage.getItem(key));
      }
      if (runtime.localStorageHookFailed && player?.core?.state) {
        localStorage.setItem("video-muted", JSON.stringify({ default: player.core.state.muted }));
        localStorage.setItem("volume", String(player.core.state.volume));
      }
      if (player?.core?.state?.quality?.group) {
        localStorage.setItem("video-quality", JSON.stringify({ default: player.core.state.quality.group }));
      }
    } catch {
    }
    playerBufferState.lastReloadAt = Date.now();
    playerBufferState.adStall = { phase: "idle" };
    playerBufferState.userPauseIntent = false;
    playerBufferState.loggedPauseIntent = false;
    const hardReload = reloadKind === "early" && !iosSoftReload;
    const refreshToken = reloadKind === "early";
    if (reloadKind === "early" && iosSoftReload) {
      debugLog(
        "iOS/iPadOS: downgrading hard reload to soft — keeps media element user-gesture-blessed (avoids black-screen + play-icon stall); access-token refresh is retained, so Source quality can still be restored. Opt-out: twitchAdSolutions_iosSoftReload=false"
      );
    }
    debugLog("Reloading Twitch player" + (hardReload ? " (hard)" : " (soft)"));
    if (hardReload) {
      try {
        armMuteRestore();
      } catch {
      }
    }
    if (hardReload || refreshToken) {
      playerBufferState.scriptPausedAt = Date.now();
    }
    playerState.setSrc({ isNewMediaPlayerInstance: hardReload, refreshAccessToken: refreshToken });
    postTwitchWorkerMessage("TriggeredPlayerReload");
    if (hardReload) {
      player.play()?.catch?.(() => {
      });
    }
    setTimeout(() => {
      try {
        for (const { key, restoreEmpty } of PRESERVED_PLAYER_SETTINGS) {
          const value = savedSettings.get(key);
          if (value != null && (value !== "" || restoreEmpty)) {
            localStorage.setItem(key, value);
          }
        }
        const video2 = getPlayerVideoElement();
        const savedMuted = savedSettings.get("video-muted");
        const userIntendedMute = savedMuted && savedMuted.includes('"default":true');
        if (video2 && video2.muted && !userIntendedMute) {
          video2.muted = false;
        }
        if (video2 && video2.buffered.length > 0 && video2.readyState >= 3) {
          const liveEdge = video2.buffered.end(video2.buffered.length - 1);
          const drift = liveEdge - video2.currentTime;
          if (hardReload && drift > 5 && Number.isFinite(liveEdge) && liveEdge < 3600) {
            debugLog(
              "Post-hard-reload seek to live — " + drift.toFixed(1) + "s behind, jumping to live edge to flush A/V drift"
            );
            video2.currentTime = liveEdge;
          } else if (drift > 2) {
            debugLog("Post-reload live drift correction: " + drift.toFixed(1) + "s behind");
            startDriftCorrection(video2);
          }
        }
      } catch {
      }
    }, 3e3);
    return "done";
  }
  var muteRestore = null;
  function armMuteRestore() {
    const prev = muteRestore;
    prev?.cancel();
    muteRestore = null;
    const v = getPlayerVideoElement();
    if (!v) return;
    const premuted = prev && prev.phase === "awaiting-media" ? prev.premuted.slice() : [];
    const wasInitiallyUnmuted = !v.muted || premuted.includes(v);
    const shouldRecover = playerBufferState.vaftEverUnmuted && state.RecoverFromSilentMute;
    if (!wasInitiallyUnmuted && !shouldRecover) return;
    if (!v.muted) {
      v.muted = true;
      premuted.push(v);
    }
    const clearLeakedPremutes = (cur, where) => {
      for (const el of premuted) {
        if (el !== cur && el.isConnected && el.muted) {
          el.muted = false;
          debugLog(
            "" + where + " — cleared leaked pre-mute on the original element (cur resolved to a different <video>)"
          );
        }
      }
    };
    const listener = (e) => {
      if (e.target && e.target.tagName === "VIDEO") restore();
    };
    const removeListeners = () => {
      document.removeEventListener("canplay", listener, true);
      document.removeEventListener("playing", listener, true);
      document.removeEventListener("loadeddata", listener, true);
    };
    const restore = () => {
      if (instance.phase !== "awaiting-media") return;
      instance.phase = "backstop";
      removeListeners();
      clearTimeout(restoreTimer);
      try {
        const cur = getPlayerVideoElement();
        if (cur) {
          cur.muted = false;
          playerBufferState.vaftEverUnmuted = true;
        }
        clearLeakedPremutes(cur, "Restore");
      } catch {
      }
    };
    const backstop = () => {
      restore();
      if (muteRestore === instance) muteRestore = null;
      try {
        const cur = getPlayerVideoElement();
        if (cur && cur.muted) {
          if (playerBufferState.userPauseIntent) {
            debugLog(
              "Hard reload backstop SKIPPED — element muted at 5500ms but userPauseIntent set (likely false-positive pause event during MSE teardown)"
            );
          } else {
            cur.muted = false;
            playerBufferState.vaftEverUnmuted = true;
            debugLog(
              "Hard reload backstop unmute fired — element was still muted at 5500ms (initial: " + (wasInitiallyUnmuted ? "unmuted, we pre-muted" : "already-muted on entry — recovering from silent Twitch re-mute") + ")"
            );
          }
        }
        if (wasInitiallyUnmuted && !playerBufferState.userPauseIntent) {
          clearLeakedPremutes(cur, "Backstop");
        }
      } catch {
      }
    };
    document.addEventListener("canplay", listener, true);
    document.addEventListener("playing", listener, true);
    document.addEventListener("loadeddata", listener, true);
    const restoreTimer = setTimeout(restore, 4e3);
    const backstopTimer = setTimeout(backstop, 5500);
    const instance = {
      phase: "awaiting-media",
      premuted,
      cancel() {
        removeListeners();
        clearTimeout(restoreTimer);
        clearTimeout(backstopTimer);
      }
    };
    muteRestore = instance;
  }

  // src/page/overlay.ts
  var cachedPlayerRootDiv = null;
  var loggedSdaHide = false;
  function hideTwitchAdOverlays() {
    if (!cachedPlayerRootDiv || !cachedPlayerRootDiv.isConnected) return;
    const sdaElements = document.querySelectorAll('[data-test-selector="sda-wrapper"]');
    for (let i = 0; i < sdaElements.length; i++) {
      const style = sdaElements[i].style;
      if (style.getPropertyValue("display") !== "none" || style.getPropertyPriority("display") !== "important") {
        style.setProperty("display", "none", "important");
        if (!loggedSdaHide) {
          loggedSdaHide = true;
          debugLog("Hidden Twitch stream display ad");
        }
      }
    }
    const primaryVideo = runtime.playerForMonitoringBuffering?.player?.getHTMLVideoElement?.();
    const allVideos = document.getElementsByTagName("video");
    for (let i = 0; i < allVideos.length; i++) {
      const vid = allVideos[i];
      let adHost = "";
      try {
        const vidSrc = vid.currentSrc || vid.getAttribute("src") || "";
        if (vidSrc && !vidSrc.startsWith("blob:")) {
          const host = new URL(vidSrc, document.location.href).hostname.toLowerCase();
          if (host === "media-amazon.com" || host.endsWith(".media-amazon.com")) {
            adHost = host;
          }
        }
      } catch {
      }
      if (adHost && vid !== primaryVideo) {
        vid.style.setProperty("display", "none", "important");
        try {
          vid.muted = true;
          if (!vid.paused) vid.pause();
        } catch {
        }
        if (!vid.dataset.tasAdHidden) {
          vid.dataset.tasAdHidden = "1";
          debugLog("Hidden separate Twitch video ad (" + adHost + ")");
        }
      } else if (vid.dataset.tasAdHidden && !adHost) {
        delete vid.dataset.tasAdHidden;
        vid.style.removeProperty("display");
        try {
          vid.muted = false;
        } catch {
        }
        debugLog("Restored recycled <video> — source is no longer an ad");
      }
    }
  }
  function updateAdblockBanner(data) {
    if (!cachedPlayerRootDiv || !cachedPlayerRootDiv.isConnected) {
      cachedPlayerRootDiv = document.querySelector(".video-player");
    }
    const playerRootDiv = cachedPlayerRootDiv;
    if (playerRootDiv != null) {
      let adBlockDiv = playerRootDiv.querySelector(".tas-adblock-overlay");
      if (adBlockDiv == null) {
        adBlockDiv = document.createElement("div");
        adBlockDiv.className = "tas-adblock-overlay";
        const notice = document.createElement("div");
        notice.className = "player-adblock-notice";
        Object.assign(notice.style, {
          color: "white",
          backgroundColor: "rgba(0, 0, 0, 0.8)",
          position: "absolute",
          top: "0px",
          left: "0px",
          padding: "5px"
        });
        const paragraph = document.createElement("p");
        notice.appendChild(paragraph);
        adBlockDiv.appendChild(notice);
        adBlockDiv.style.display = "none";
        adBlockDiv.P = paragraph;
        playerRootDiv.appendChild(adBlockDiv);
      }
      if (adBlockDiv.P) {
        const text = data.allBackupsAdLaden ? "Waiting for an ad-free Twitch stream — every tested backup session currently has ads" : "Blocking" + (data.isMidroll ? " midroll" : "") + " ads" + (data.isStrippingAdSegments ? " (stripping)" : "") + (data.activeBackupPlayerType ? " (" + data.activeBackupPlayerType + ")" : "");
        if (adBlockDiv.P.textContent !== text) {
          adBlockDiv.P.textContent = text;
        }
      }
      const display = data.hasAds && playerBufferState.isLive ? "block" : "none";
      if (adBlockDiv.style.display !== display) {
        adBlockDiv.style.display = display;
      }
      if (data.hasAds) {
        hideTwitchAdOverlays();
      }
    }
  }

  // src/page/wedge.ts
  var WATCH_EVALS = 40;
  var MIN_ADVANCE_S = 0.3;
  var HEALTHY_FRAMES = 5;
  var WEDGED_MAX_FRAMES = 1;
  var HEALTHY_TO_DISARM = 3;
  var EVIDENCE_TO_ACT = 6;
  function armWedgeWatch() {
    return { phase: "watching", evalsLeft: WATCH_EVALS, last: null, evidence: 0, healthy: 0, actions: 0 };
  }
  function wedgeSample(watch, time, frames) {
    if (watch.phase !== "watching") return { next: watch, step: { action: "none" } };
    const prev = watch.last;
    const w = { ...watch, last: { time, frames } };
    if (!prev || time <= prev.time + MIN_ADVANCE_S) {
      return { next: w, step: { action: "none" } };
    }
    w.evalsLeft--;
    const framesDelta = frames - prev.frames;
    let step = { action: "none" };
    if (framesDelta < 0) {
      w.evidence = 0;
      w.healthy = 0;
    } else if (framesDelta >= HEALTHY_FRAMES) {
      w.evidence = 0;
      w.healthy++;
      if (w.healthy >= HEALTHY_TO_DISARM) return { next: { phase: "disarmed" }, step };
    } else if (framesDelta <= WEDGED_MAX_FRAMES) {
      w.healthy = 0;
      w.evidence++;
      if (w.evidence >= EVIDENCE_TO_ACT) {
        w.evidence = 0;
        w.actions++;
        const action = w.actions >= 2 ? "reload" : "nudge";
        step = { action, time, elapsed: time - prev.time, framesDelta };
        if (action === "reload") return { next: { phase: "disarmed" }, step };
      }
    } else {
      w.healthy = 0;
    }
    return { next: w.evalsLeft > 0 ? w : { phase: "disarmed" }, step };
  }

  // src/page/buffer-monitor.ts
  var RELOAD_GRACE_MS = 15e3;
  var BACKUP_SWITCH_GRACE_MS = 1e4;
  var SCRIPT_PAUSE_ECHO_MS = 2e3;
  var USER_PAUSE_GESTURE_MS = 1800;
  var UNINTENDED_PAUSE_GRACE_MS = 1200;
  var AUTO_RESUME_RETRY_MS = 2500;
  var MAX_AUTO_RESUME_ATTEMPTS = 3;
  var AD_STALL_RELOAD_AFTER_MS = 3e3;
  var AD_STALL_COOLDOWN_MS = 15e3;
  function within(at, ms) {
    return !!at && Date.now() - at < ms;
  }
  function isTextEntryTarget(target) {
    const element = target?.nodeType === 1 ? target : target?.parentElement;
    if (!element) return false;
    return !!element.closest('input, textarea, select, [contenteditable="true"], [role="textbox"]');
  }
  function isPlayerInteractionTarget(target) {
    const element = target?.nodeType === 1 ? target : target?.parentElement;
    if (!element) return false;
    return !!element.closest(
      '.video-player__container, .video-player, .player-controls, [data-a-target="player-play-pause-button"], [data-a-target="player-overlay-play-button"], [data-a-target="player-overlay-pause-button"]'
    );
  }
  function isPlayerPauseControlTarget(target) {
    const element = target?.nodeType === 1 ? target : target?.parentElement;
    if (!element) return false;
    return !!element.closest(
      '[data-a-target="player-play-pause-button"], [data-a-target="player-overlay-play-button"], [data-a-target="player-overlay-pause-button"]'
    );
  }
  function rememberUserPauseGesture(event) {
    if (!event?.isTrusted) return;
    if (event.type === "pointerdown") {
      // A click elsewhere in the player (video surface, quality menu, volume, etc.)
      // is not proof that the user requested a pause. Only the play/pause controls count.
      if (isPlayerPauseControlTarget(event.target)) {
        playerBufferState.lastUserPauseGestureAt = Date.now();
      }
      return;
    }
    if (event.type === "keydown") {
      const key = event.key;
      if (key !== " " && key !== "Spacebar" && key?.toLowerCase() !== "k") return;
      if (event.altKey || event.ctrlKey || event.metaKey || isTextEntryTarget(event.target)) return;
      // Keep keyboard shortcuts working when the player surface or controls have focus.
      if (isPlayerInteractionTarget(event.target) || isPlayerInteractionTarget(document.activeElement)) {
        playerBufferState.lastUserPauseGestureAt = Date.now();
      }
    }
  }
  function checkUnrequestedPause(player, twitchState) {
    const video = player?.getHTMLVideoElement?.();
    const isLiveContent = twitchState?.props?.content?.type === "live";
    if (!video || !isLiveContent || video.ended || document.hidden) {
      playerBufferState.unintendedPauseSince = 0;
      return;
    }
    // Ad breaks and playlist stripping must not disable pause recovery indefinitely.
    // Give Twitch time to complete the initial ad/backup transition and any player reload,
    // then resume a live stream that remains paused without an actual user pause gesture.
    if (within(playerBufferState.lastBackupSwitchAt, BACKUP_SWITCH_GRACE_MS) ||
        within(playerBufferState.lastReloadAt, RELOAD_GRACE_MS)) {
      playerBufferState.unintendedPauseSince = 0;
      return;
    }
    const isPaused = player.isPaused?.() || video.paused;
    if (!isPaused) {
      playerBufferState.unintendedPauseSince = 0;
      playerBufferState.autoResumeAttempts = 0;
      return;
    }
    if (within(playerBufferState.lastUserPauseGestureAt, USER_PAUSE_GESTURE_MS)) {
      playerBufferState.userPauseIntent = true;
    }
    if (playerBufferState.userPauseIntent) {
      playerBufferState.unintendedPauseSince = 0;
      return;
    }
    if (video.readyState < 2) return;
    if (!playerBufferState.unintendedPauseSince) {
      playerBufferState.unintendedPauseSince = Date.now();
      return;
    }
    if (Date.now() - playerBufferState.unintendedPauseSince < UNINTENDED_PAUSE_GRACE_MS || playerBufferState.autoResumeAttempts >= MAX_AUTO_RESUME_ATTEMPTS || within(playerBufferState.lastAutoResumeAttemptAt, AUTO_RESUME_RETRY_MS)) {
      return;
    }
    playerBufferState.lastAutoResumeAttemptAt = Date.now();
    playerBufferState.autoResumeAttempts++;
    debugLog(
      "Live player remained paused without a user pause gesture — attempting auto-resume (" + playerBufferState.autoResumeAttempts + "/" + MAX_AUTO_RESUME_ATTEMPTS + ")"
    );
    try {
      player.play()?.catch?.(() => {
      });
    } catch {
    }
  }
  var PIP_PLAYBACK_STARTUP_MS = 5e3;
  var PIP_PLAYBACK_STALL_MS = 5e3;
  var PIP_PLAYBACK_MIN_PROGRESS_S = 1.25;

  function startPipBackupPlaybackWatch(value) {
    if (!value || value.playerType !== "picture-by-picture" ||
        !Number.isFinite(value.breakStartedAt)) return;
    playerBufferState.pipBackupWatch = {
      channelName: typeof value.channelName === "string" ? value.channelName : "",
      breakStartedAt: value.breakStartedAt,
      startedAt: Date.now(),
      lastProgressAt: Date.now(),
      lastCurrentTime: null,
      progressSeconds: 0,
      progressSamples: 0,
      confirmedPlayback: false,
      player: null,
      video: null,
      suspendedAt: 0
    };
    debugLog("PIP selected — verifying playback on Twitch's active player before treating the 360p fallback as working");
  }

  function stopPipBackupPlaybackWatch(value) {
    const watch = playerBufferState.pipBackupWatch;
    if (!watch) return;
    if (value && Number.isFinite(value.breakStartedAt) && value.breakStartedAt !== watch.breakStartedAt) return;
    playerBufferState.pipBackupWatch = null;
  }

  function failPipBackupPlayback(watch, reason) {
    if (playerBufferState.pipBackupWatch !== watch) return;
    playerBufferState.pipBackupWatch = null;
    debugLog("PIP playlist was accepted but actual video playback failed (" + reason + ") — abandoning PIP for this ad break and requesting Source candidates");
    postTwitchWorkerMessage("PipPlaybackFailed", {
      channelName: watch.channelName,
      breakStartedAt: watch.breakStartedAt,
      reason
    });
  }

  function checkPipBackupPlayback() {
    const watch = playerBufferState.pipBackupWatch;
    if (!watch) return;
    if (!playerBufferState.inAdBreak) {
      playerBufferState.pipBackupWatch = null;
      return;
    }
    const now = Date.now();
    // Hidden tabs, intentional pauses, and Twitch's switch/reload grace all suspend
    // the watchdog clock. The 5s startup window begins only when playback can be judged.
    const inTransitionGrace =
      within(playerBufferState.lastBackupSwitchAt, BACKUP_SWITCH_GRACE_MS) ||
      within(playerBufferState.lastReloadAt, RELOAD_GRACE_MS);
    if (document.hidden || playerBufferState.userPauseIntent || inTransitionGrace) {
      if (!watch.suspendedAt) watch.suspendedAt = now;
      return;
    }
    if (watch.suspendedAt) {
      const suspendedFor = now - watch.suspendedAt;
      watch.startedAt += suspendedFor;
      watch.lastProgressAt = now;
      watch.lastCurrentTime = null;
      watch.progressSeconds = 0;
      watch.progressSamples = 0;
      watch.suspendedAt = 0;
    }

    // Observe the video exposed by Twitch's active React player, not an unrelated
    // non-hidden video elsewhere on the page (for example an extension/ad element).
    let player = null;
    let video = null;
    try {
      player = runtime.playerForMonitoringBuffering?.player || null;
      video = player?.getHTMLVideoElement?.() || null;
    } catch {
      player = null;
      video = null;
    }
    if (!player || !video || video.ended) {
      if (now - watch.startedAt >= PIP_PLAYBACK_STARTUP_MS) {
        failPipBackupPlayback(watch, "Twitch player video unavailable during startup grace");
      }
      return;
    }
    if (watch.player !== player || watch.video !== video) {
      watch.player = player;
      watch.video = video;
      watch.lastCurrentTime = Number.isFinite(video.currentTime) ? video.currentTime : null;
      watch.lastProgressAt = now;
      watch.startedAt = now;
      watch.progressSeconds = 0;
      watch.progressSamples = 0;
      watch.confirmedPlayback = false;
      return;
    }

    const currentTime = Number(video.currentTime);
    if (!video.paused && video.readyState >= 2 && Number.isFinite(currentTime)) {
      if (watch.lastCurrentTime !== null) {
        const delta = currentTime - watch.lastCurrentTime;
        if (delta > 0.05 && delta < 2) {
          watch.progressSeconds += delta;
          watch.progressSamples++;
          watch.lastProgressAt = now;
        }
      }
      watch.lastCurrentTime = currentTime;
    }

    if (!watch.confirmedPlayback &&
        watch.progressSamples >= 3 &&
        watch.progressSeconds >= PIP_PLAYBACK_MIN_PROGRESS_S) {
      watch.confirmedPlayback = true;
      watch.lastProgressAt = now;
      debugLog("PIP playback verified — video time advanced " + watch.progressSeconds.toFixed(1) + "s across " + watch.progressSamples + " samples");
    }

    if (!watch.confirmedPlayback && now - watch.startedAt >= PIP_PLAYBACK_STARTUP_MS) {
      failPipBackupPlayback(watch, "video time never advanced during startup grace");
    } else if (watch.confirmedPlayback && now - watch.lastProgressAt >= PIP_PLAYBACK_STALL_MS) {
      failPipBackupPlayback(watch, "video time stopped advancing for " + Math.round((now - watch.lastProgressAt) / 1e3) + "s");
    }
  }

  var pendingTick = false;
  function startBufferMonitor() {
    document.addEventListener("pointerdown", rememberUserPauseGesture, true);
    document.addEventListener("keydown", rememberUserPauseGesture, true);
    state.PageHidden = !!document.hidden;
    postTwitchWorkerMessage("UpdatePageVisibility", state.PageHidden);
    monitorPlayerBuffering();
    document.addEventListener("visibilitychange", () => {
      state.PageHidden = !!document.hidden;
      postTwitchWorkerMessage("UpdatePageVisibility", state.PageHidden);
      if (!document.hidden && !pendingTick) {
        pendingTick = true;
        setTimeout(() => {
          pendingTick = false;
          monitorPlayerBuffering();
        }, 100);
      }
    });
  }
  function monitorPlayerBuffering() {
    runtime.playerForMonitoringBuffering = null;
    if (isCurrentPageManuallyBypassed()) return;
    {
      const playerAndState = getPlayerAndState();
      if (playerAndState && playerAndState.player && playerAndState.state) {
        runtime.playerForMonitoringBuffering = {
          player: playerAndState.player,
          state: playerAndState.state
        };
        const video = playerAndState.player.getHTMLVideoElement?.();
        if (video && !video.__tasIntentHooked) {
          video.__tasIntentHooked = true;
          video.addEventListener("pause", () => {
            if (within(playerBufferState.scriptPausedAt, SCRIPT_PAUSE_ECHO_MS)) return;
            if (within(playerBufferState.lastUserPauseGestureAt, USER_PAUSE_GESTURE_MS)) {
              playerBufferState.userPauseIntent = true;
              playerBufferState.loggedPauseIntent = false;
              playerBufferState.unintendedPauseSince = 0;
              debugLog("User pause confirmed by a recent player-control gesture — preserving pause");
            } else {
              debugLog("Ignoring pause event without a user player-control gesture — likely Twitch initialization or media reconfiguration");
            }
          });
          video.addEventListener("play", () => {
            playerBufferState.userPauseIntent = false;
            playerBufferState.loggedPauseIntent = false;
            playerBufferState.lastUserPauseGestureAt = 0;
            playerBufferState.unintendedPauseSince = 0;
            playerBufferState.autoResumeAttempts = 0;
          });
        }
      }
    }
    if (runtime.playerForMonitoringBuffering) {
      try {
        const { player, state: twitchState } = runtime.playerForMonitoringBuffering;
        if (!player.core) {
          runtime.playerForMonitoringBuffering = null;
        } else {
          checkUnrequestedPause(player, twitchState);
          checkStall(player, twitchState);
        }
      } catch (err) {
        console.error("error when monitoring player for buffering: " + err);
        runtime.playerForMonitoringBuffering = null;
      }
    }
    checkPipBackupPlayback();
    checkPostBreakWedge();
    checkAdStall();
    const isLive = runtime.playerForMonitoringBuffering?.state?.props?.content?.type === "live";
    if (playerBufferState.isLive && !isLive) {
      runtime.isActivelyStrippingAds = false;
      updateAdblockBanner({
        hasAds: false
      });
    }
    playerBufferState.isLive = isLive;
    try {
      hideTwitchAdOverlays();
    } catch {
    }
    const shouldThrottle = typeof document !== "undefined" && document.hidden && !document.pictureInPictureElement && !playerBufferState.inAdBreak;
    const nextDelay = shouldThrottle ? state.PlayerBufferingDelay * 3 : state.PlayerBufferingDelay;
    setTimeout(monitorPlayerBuffering, nextDelay);
  }
  function onChannelChange(channelName) {
    playerBufferState.channelName = channelName;
    playerBufferState.pipBackupWatch = null;
    playerBufferState.hasStreamStarted = false;
    resetStallLadder(playerBufferState.stall);
    playerBufferState.userPauseIntent = false;
    playerBufferState.loggedPauseIntent = false;
    playerBufferState.lastUserPauseGestureAt = 0;
    playerBufferState.unintendedPauseSince = 0;
    playerBufferState.lastAutoResumeAttemptAt = 0;
    playerBufferState.autoResumeAttempts = 0;
    playerBufferState.hasHadData = false;
    playerBufferState.adStall = { phase: "idle" };
  }
  function checkStall(player, twitchState) {
    if (twitchState.props?.content?.type !== "live" || player.isPaused()) {
      return;
    }
    const video = player.getHTMLVideoElement();
    if (!video || video.ended || (video.readyState ?? 0) < 1 || playerBufferState.lastFixTime > Date.now() - state.PlayerBufferingMinRepeatDelay || runtime.isActivelyStrippingAds || playerBufferState.inAdBreak || within(playerBufferState.lastReloadAt, RELOAD_GRACE_MS) || within(playerBufferState.lastBackupSwitchAt, BACKUP_SWITCH_GRACE_MS)) {
      return;
    }
    const m3u8Url = player.core?.state?.path;
    if (m3u8Url) {
      const lastSlash = m3u8Url.lastIndexOf("/");
      const queryStart = m3u8Url.indexOf("?", lastSlash);
      const fileName = m3u8Url.substring(lastSlash + 1, queryStart !== -1 ? queryStart : void 0);
      if (fileName?.endsWith(".m3u8")) {
        const channelName = fileName.slice(0, -5);
        if (playerBufferState.channelName !== channelName) {
          onChannelChange(channelName);
        }
      }
    }
    if (player.getState() === "Playing") {
      playerBufferState.hasStreamStarted = true;
    }
    const position = player.core?.state?.position;
    const bufferedPosition = player.core?.state?.bufferedPosition;
    const bufferDuration = player.getBufferDuration();
    const videoCurrentTime = video.currentTime;
    if (position === void 0 || bufferedPosition === void 0) {
      playerBufferState.stall.frozenTicks = 0;
      return;
    }
    if (playerBufferState.videoElement && playerBufferState.videoElement !== video) {
      resetStallLadder(playerBufferState.stall);
    }
    playerBufferState.videoElement = video;
    const step = stallTick(
      playerBufferState.stall,
      observeStall(video, position, bufferedPosition, bufferDuration, videoCurrentTime),
      state.PlayerBufferingSameStateCount,
      !state.DisableReloadCap
    );
    if (step.action !== "none") {
      const note = step.capped ? " (reload cap reached, pause/play only — set twitchAdSolutions_disableReloadCap=true to bypass)" : step.action === "reload" ? " (escalating to reload)" : "";
      debugLog(
        "Attempt to fix buffering position:" + playerBufferState.position + " bufferedPosition:" + playerBufferState.bufferedPosition + " bufferDuration:" + playerBufferState.bufferDuration + note
      );
      if (video.buffered.length > 1) {
        for (let bi = 0; bi < video.buffered.length; bi++) {
          if (video.buffered.start(bi) > video.currentTime + 0.5) {
            debugLog(
              "Seeking past " + (video.buffered.start(bi) - video.currentTime).toFixed(1) + "s buffer gap"
            );
            video.currentTime = video.buffered.start(bi);
            startDriftCorrection(video);
            break;
          }
        }
      }
      debugLog(
        "Video state: readyState=" + video.readyState + " networkState=" + video.networkState + " buffered=" + (video.buffered.length > 0 ? video.buffered.end(video.buffered.length - 1).toFixed(1) : 0) + " currentTime=" + video.currentTime.toFixed(1) + " paused=" + video.paused
      );
      doTwitchPlayerTask(step.action === "reload" ? "reload" : "pausePlay");
      playerBufferState.lastFixTime = Date.now();
    }
    if (playerBufferState.position > 0 && position - playerBufferState.position > 5 && !playerBufferState.inAdBreak && !within(playerBufferState.lastBackupSwitchAt, BACKUP_SWITCH_GRACE_MS) && (!playerBufferState.lastDriftStartedAt || Date.now() - playerBufferState.lastDriftStartedAt >= 3e4)) {
      debugLog(
        "Position jumped " + (position - playerBufferState.position).toFixed(1) + "s — starting drift correction"
      );
      const jumpVideo = player.getHTMLVideoElement?.();
      if (jumpVideo) startDriftCorrection(jumpVideo);
      playerBufferState.lastDriftStartedAt = Date.now();
    }
    playerBufferState.position = position;
    playerBufferState.videoCurrentTime = videoCurrentTime;
    playerBufferState.bufferedPosition = bufferedPosition;
    playerBufferState.bufferDuration = bufferDuration;
  }
  function observeStall(video, position, bufferedPosition, bufferDuration, videoCurrentTime) {
    if (video.readyState < 2 || video.paused) {
      return "hold";
    }
    const positionFrozen = playerBufferState.position === position && (playerBufferState.videoCurrentTime === void 0 || playerBufferState.videoCurrentTime === videoCurrentTime);
    const stalled = playerBufferState.hasStreamStarted && // AND, not OR: on Firefox at the live edge the buffer breathes at ~1-2s while currentTime
    // waits on a segment, and a pause/play there knocks the player back to readyState 1,
    // currentTime 0.
    positionFrozen && bufferDuration < state.PlayerBufferingDangerZone && playerBufferState.bufferedPosition === bufferedPosition && playerBufferState.bufferDuration >= bufferDuration && (position !== 0 || bufferedPosition !== 0 || bufferDuration !== 0);
    return stalled ? "frozen" : "healthy";
  }
  function checkPostBreakWedge() {
    const inAd = playerBufferState.inAdBreak;
    if (playerBufferState.wedgeWasInAdBreak && !inAd) {
      playerBufferState.wedge = armWedgeWatch();
    }
    playerBufferState.wedgeWasInAdBreak = inAd;
    const monitored = runtime.playerForMonitoringBuffering;
    if (state.DisablePostBreakWedge || inAd || playerBufferState.wedge.phase !== "watching" || playerBufferState.userPauseIntent || !monitored || monitored.state?.props?.content?.type !== "live") {
      return;
    }
    try {
      const wv = monitored.player?.getHTMLVideoElement?.();
      if (!wv || wv.ended || wv.paused || !(wv.videoWidth > 0) || (wv.readyState ?? 0) < 2 || typeof wv.getVideoPlaybackQuality !== "function") {
        return;
      }
      let totalFrames = -1;
      try {
        totalFrames = Number(wv.getVideoPlaybackQuality()?.totalVideoFrames);
      } catch {
      }
      if (!Number.isFinite(totalFrames) || totalFrames < 0) {
        return;
      }
      const { next, step } = wedgeSample(playerBufferState.wedge, wv.currentTime || 0, totalFrames);
      playerBufferState.wedge = next;
      if (step.action === "none") {
        return;
      }
      debugLog(
        "Post-break video wedge — playhead advancing at " + step.time.toFixed(1) + "s but only " + Math.max(0, step.framesDelta) + " decoded frame(s) over " + step.elapsed.toFixed(1) + "s (audio-alive/video-frozen after break) — " + (step.action === "reload" ? "hard reload" : "pause/play nudge") + " (video-wedge recovery)"
      );
      if (step.action === "nudge") {
        doTwitchPlayerTask("pausePlay");
      } else if (within(playerBufferState.lastReloadAt, RELOAD_GRACE_MS)) {
        debugLog("Post-break wedge reload SUPPRESSED — a reload fired <15s ago; relying on it");
      } else {
        doTwitchPlayerTask("reload", "early");
      }
      playerBufferState.lastFixTime = Date.now();
    } catch {
    }
  }
  function checkAdStall() {
    if (!runtime.isActivelyStrippingAds) {
      playerBufferState.adStall = { phase: "idle" };
      return;
    }
    if (!runtime.playerForMonitoringBuffering) {
      return;
    }
    try {
      const video = runtime.playerForMonitoringBuffering.player?.getHTMLVideoElement?.();
      if (!video || video.ended || playerBufferState.userPauseIntent) {
        return;
      }
      if (video.readyState >= 3) {
        playerBufferState.hasHadData = true;
      }
      const isStalled = video.readyState < 3 && (video.paused || video.networkState === 2);
      if (!isStalled) {
        playerBufferState.adStall = { phase: "idle" };
        return;
      }
      if (within(playerBufferState.lastReloadAt, AD_STALL_COOLDOWN_MS) || !playerBufferState.hasHadData) {
        return;
      }
      const stall = playerBufferState.adStall;
      if (stall.phase === "idle") {
        playerBufferState.adStall = { phase: "stalling", since: Date.now() };
      } else if (stall.phase === "stalling" && Date.now() - stall.since > AD_STALL_RELOAD_AFTER_MS) {
        // A loading indicator during an ad is expected while ad segments are being
        // stripped/replaced. Reloading the player here can create another loading
        // cycle, so this fork observes the stall but does not force an early reload.
        debugLog(
          "Loading detected during ad break (" + ((Date.now() - stall.since) / 1e3).toFixed(1) + "s, readyState=" + video.readyState + ") — automatic ad-stall reload disabled"
        );
        playerBufferState.adStall = { phase: "suppressed" };
      }
    } catch {
    }
  }

  // src/page/fetch-hook.ts
  var pageRealFetch = null;
  var csaiRequestCounts = /* @__PURE__ */ Object.create(null);
  function countCsaiRequest(url, transport) {
    const csaiType = url.includes("bp=midroll") ? "midroll" : url.includes("bp=preroll") ? "preroll" : "unknown";
    const inBreak = playerBufferState.inAdBreak === true;
    let c = csaiRequestCounts[csaiType];
    if (!c) {
      c = { inBreak: 0, noBreak: 0 };
      csaiRequestCounts[csaiType] = c;
    }
    const n = inBreak ? ++c.inBreak : ++c.noBreak;
    if (n !== 1 && n % 10 !== 0) {
      return;
    }
    const chan = playerBufferState.channelName ? " on " + playerBufferState.channelName : "";
    debugLog(
      "CSAI ad request (" + transport + ") — type: " + csaiType + chan + (inBreak ? " during a detected break" : " with NO break detected — vaft never saw this ad") + " | this type so far: " + c.noBreak + " unseen, " + c.inBreak + " during breaks" + (n === 1 ? " (client-side insertion, not blockable via m3u8)" : "")
    );
  }
  function getFetchInputUrl(input) {
    try {
      if (typeof input === "string") return input;
      if (typeof URL !== "undefined" && input instanceof URL) return input.href;
      if (typeof Request !== "undefined" && input instanceof Request) return input.url;
    } catch {
    }
    return "";
  }
  function getFetchInputHeaders(input, init) {
    try {
      let headers;
      if (init && init.headers !== void 0) {
        headers = init.headers;
      } else if (typeof Request !== "undefined" && input instanceof Request) {
        headers = input.headers;
      }
      return new Headers(headers);
    } catch {
      return null;
    }
  }
  function isTwitchGraphqlRequest(inputUrl) {
    try {
      const parsed = new URL(inputUrl, window.location.href);
      const hostname = parsed.hostname.toLowerCase();
      const allowedHost = hostname === "gql.twitch.tv" || hostname === "api.twitch.tv";
      return parsed.protocol === "https:" && !parsed.username && !parsed.password && allowedHost && (parsed.pathname === "/gql" || parsed.pathname.startsWith("/gql/"));
    } catch {
      return false;
    }
  }
  function hookFetch() {
    let hasLoggedHeaders = false;
    const realFetch = window.fetch;
    pageRealFetch = realFetch;
    const hook = maskAsNative(async function(input, init) {
      // Twitch navigation is an SPA: a page can enter an excluded channel without
      // rerunning the userscript. In that case, leave its requests untouched.
      if (isCurrentPageManuallyBypassed()) return realFetch.apply(this, arguments);
      let forwardedArgs = arguments;
      const inputUrl = getFetchInputUrl(input);
      const isGraphql = !!inputUrl && isTwitchGraphqlRequest(inputUrl);
      if (isGraphql) {
        const headers = getFetchInputHeaders(input, init);
        if (headers) {
          for (const relay of GQL_HEADER_RELAYS) {
            let value;
            for (const name of relay.headers) {
              value = headers.get(name);
              if (value !== null) break;
            }
            if (value !== null && value !== void 0 && state[relay.field] !== value) {
              state[relay.field] = value;
              postTwitchWorkerMessage(relay.key, value);
            }
          }
        }
        if (!hasLoggedHeaders && state.GQLDeviceID && state.AuthorizationHeader) {
          hasLoggedHeaders = true;
          debugLog(
            "GQL headers captured — DeviceId: " + (state.GQLDeviceID ? "yes" : "no") + ", Auth: " + (state.AuthorizationHeader ? "yes" : "no") + ", Integrity: " + (state.ClientIntegrityHeader ? "yes" : "no")
          );
        }

        // Request bodies are read from a clone so Twitch's original Request remains usable.
        let body = init?.body;
        let bodyIsFromRequest = false;
        if (body === void 0 && typeof Request !== "undefined" && input instanceof Request && input.body) {
          try {
            body = await input.clone().text();
            bodyIsFromRequest = true;
          } catch {
          }
        }
        if (typeof body === "string" && body.includes("PlaybackAccessToken")) {
          try {
            const newBody = JSON.parse(body);
            const isBatch = Array.isArray(newBody);
            const originalOperations = isBatch ? newBody : [newBody];
            const operations = originalOperations.filter((operation) =>
              !(operation?.operationName === "PlaybackAccessToken" &&
                operation?.variables?.playerType === "picture-by-picture")
            );
            const suppressedPipRequests = originalOperations.length - operations.length;
            let rewrittenBody = body;

            if (suppressedPipRequests > 0) {
              // Suppress only Twitch's own PIP token operation. Preserve unrelated
              // operations if Twitch sends a mixed GraphQL batch.
              rewrittenBody = operations.length
                ? JSON.stringify(isBatch ? operations : operations[0])
                : "";
              debugLog("Suppressed Twitch PIP token request" +
                (operations.length ? " while preserving " + operations.length + " other GraphQL operation(s)" : ""));
            }

            if (state.ForceAccessTokenPlayerType && operations.length > 0) {
              let replacedPlayerType = "";
              let changedPlayerType = false;
              for (const operation of operations) {
                if (operation?.operationName !== "PlaybackAccessToken") continue;
                const playerType = operation?.variables?.playerType;
                if (playerType && playerType !== state.ForceAccessTokenPlayerType) {
                  replacedPlayerType = playerType;
                  operation.variables.playerType = state.ForceAccessTokenPlayerType;
                  changedPlayerType = true;
                }
              }
              if (changedPlayerType) {
                debugLog(
                  `Replaced '${replacedPlayerType}' player type with '${state.ForceAccessTokenPlayerType}' player type`
                );
                rewrittenBody = operations.length
                  ? JSON.stringify(isBatch ? operations : operations[0])
                  : "";
              }
            }
            if (rewrittenBody !== body) {
              if (init) {
                const nextInit = { ...init, body: rewrittenBody };
                const args = Array.from(arguments);
                args[1] = nextInit;
                forwardedArgs = args;
              } else if (bodyIsFromRequest && typeof Request !== "undefined" && input instanceof Request) {
                forwardedArgs = [new Request(input, { body: rewrittenBody })];
              }
            }
          } catch (error) {
            // JSON parsing was already guarded; unfamiliar bodies must pass through unchanged.
            debugLog("Skipping player-type rewrite for an unrecognized GraphQL body: " + error.message);
          }
        }
      }
      if (inputUrl.includes("edge.ads.twitch.tv")) {
        countCsaiRequest(inputUrl, "fetch");
      }
      return realFetch.apply(this, forwardedArgs);
    }, "fetch");
    if (installHook(window, "fetch", hook, "window fetch", debugLog)) {
      debugLog("Window fetch hook installed");
    }
  }

  function hookXhr() {
    const realXHROpen = XMLHttpRequest.prototype.open;
    const hook = maskAsNative(function(_method, url) {
      if (isCurrentPageManuallyBypassed()) return realXHROpen.apply(this, arguments);
      if (typeof url === "string" && url.includes("edge.ads.twitch.tv")) {
        countCsaiRequest(url, "xhr");
      }
      return realXHROpen.apply(this, arguments);
    }, "open");
    installHook(XMLHttpRequest.prototype, "open", hook, "XMLHttpRequest.open", debugLog);
  }

  // src/shared/wasm-worker.ts
  function getWasmWorkerJs(twitchBlobUrl, cache) {
    if (cache.url === twitchBlobUrl && cache.text !== null) return cache.text;
    const req = new XMLHttpRequest();
    req.open("GET", twitchBlobUrl, false);
    req.overrideMimeType("text/javascript");
    req.send();
    const text = req.responseText;
    cache.url = twitchBlobUrl;
    cache.text = text;
    return text;
  }
  var pageWorkerSourceCache = { url: null, text: null };

  // ---------------------------------------------------------------------------
  // Isolated Twitch worker runtime. Shared pure helpers are passed into the worker
  // bundle at construction time so the page and worker use one source definition.
  // ---------------------------------------------------------------------------
  // src/page/worker-bundle.ts
  function runWorker(__vaftInit, __vaftShared) {
  const { defaultSharedConfig, GQL_HEADER_RELAYS, getWasmWorkerJs, installHook, createDebugLogger, loginLabel } = __vaftShared;
(() => {
  "use strict";
  const WORKER_MS_PER_SECOND = 1e3;
  const RECENT_NATIVE_RELOAD_GUARD_MS = 8 * WORKER_MS_PER_SECOND;
  const AD_CACHE_PRUNE_INTERVAL_MS = 60 * WORKER_MS_PER_SECOND;
  const AD_CACHE_ENTRY_TTL_MS = 120 * WORKER_MS_PER_SECOND;
  const AD_CACHE_MAX_ENTRIES = 1000;
  const AD_CACHE_EVICT_BATCH_SIZE = 200;
  // src/shared/types.ts
  var LOW_QUALITY_PLAYER_TYPES = ["picture-by-picture"];
  function isLowQualityPlayerType(playerType) {
    return playerType !== null && LOW_QUALITY_PLAYER_TYPES.includes(playerType);
  }

  // src/worker/state.ts
  function createWorkerState() {
    return {
      ...defaultSharedConfig(),
      // Match Twitch's twitch-stitched-* DATERANGE classes; a bare 'stitched' gave false positives.
      AdSignifiers: [
        "stitched-ad",
        "EXT-X-CUE-OUT",
        "twitch-stitched",
        'EXT-X-DATERANGE:CLASS="twitch-maf-ad"',
        'EXT-X-DATERANGE:CLASS="twitch-trigger"'
      ],
      // Twitch DATERANGE classes seen on non-ad playlists; the unknown-marker log skips them.
      KnownNonAdSignifiers: ["twitch-session", "twitch-stream-source", "twitch-ad-quartile", "twitch-assignment"],
      // Twitch can leave stitched-ad dateranges in a rolling playlist after the live marker
      // has resumed. Require a timestamped live marker after the latest ad and multiple
      // trailing live segments before treating those old markers as completed.
      LiveMarkerBreakEnd: true,
      MainLiveMarkerMinLive: 4,
      BackupLiveMarkerMinLive: 4,
      AdSegmentURLPatterns: ["/adsquared/", "/_404/", "/processing"],
      TwitchAdUrlRewriteRegex: /(X-TV-TWITCH-AD(?:-[A-Z]+)*-URLS?=")[^"]*(")/g,
      UriAttributeRegex: /URI="([^"]+)"/,
      BackupPlayerTypes: [
        // First clean type wins. Twitch's GQL answers 'server error' to embed tokens requested
        // from twitch.tv, so embed goes last.
        "site",
        //Source
        "popout",
        //Source
        "mobile_web",
        //Mobile
        "embed"
        //Source
        // Not 'autoplay': committed as a backup, the player loops a loading circle once the
        // backup is released, since autoplay variants don't transition back to the main stream's.
      ],
      PlayerReloadMinimalRequestsTime: 1500,
      StreamInfos: /* @__PURE__ */ Object.create(null),
      StreamInfosByUrl: /* @__PURE__ */ Object.create(null),
      SimulatedAdsDepth: 0,
      V2API: false,
      AdSegmentCache: /* @__PURE__ */ new Map(),
      AllSegmentsAreAdSegments: false,
      StreamInfoMaxAgeMs: 30 * 60 * 1e3
    };
  }
  var state = createWorkerState();
  var debugLog = createDebugLogger(() => state.DebugLogs !== false);
  var workerSourceCache = { url: null, text: null };

  // src/worker/ads.ts
  function hasAdTags(textStr) {
    return state.AdSignifiers.some((s) => s && textStr.includes(s));
  }
  function getLiveResumeMs(textStr) {
    if (typeof textStr !== "string") return 0;
    let lastAdStartMs = 0;
    const liveStarts = [];
    for (const line of textStr.split(/\r?\n/)) {
      if (!line.startsWith("#EXT-X-DATERANGE:")) continue;
      const startMatch = line.match(/START-DATE="([^"]+)"/);
      const startMs = startMatch ? Date.parse(startMatch[1]) : NaN;
      if (!Number.isFinite(startMs)) continue;
      if (line.includes('CLASS="twitch-stream-source"') && line.includes('STREAM-SOURCE="live"')) {
        liveStarts.push(startMs);
      } else if (line.includes('CLASS="twitch-stitched-ad"') && /[,:]DURATION=[0-9.]+/.test(line)) {
        lastAdStartMs = Math.max(lastAdStartMs, startMs);
      }
    }
    if (!lastAdStartMs) return 0;
    let resumeMs = 0;
    for (const startMs of liveStarts) {
      if (startMs > lastAdStartMs && (!resumeMs || startMs < resumeMs)) resumeMs = startMs;
    }
    return resumeMs;
  }
  function getLiveMarkerAdOver(textStr, minTrailingLive) {
    const resumeMs = getLiveResumeMs(textStr);
    let trailingLive = 0;
    if (resumeMs > 0) {
      const lines = textStr.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        if (!lines[i].startsWith("#EXTINF")) continue;
        if (!lines[i].includes(",live")) break;
        trailingLive++;
      }
    }
    return { over: resumeMs > 0 && trailingLive >= minTrailingLive, trailingLive, resumeMs };
  }
  function getHeldAdSegmentUrls(textStr) {
    const lines = textStr.split(/\r?\n/);
    const urls = [];
    for (let i = 0; i < lines.length - 1; i++) {
      if (lines[i].startsWith("#EXTINF") && !lines[i].includes(",live")) {
        const url = lines[i + 1].trim();
        if (url && !url.startsWith("#")) urls.push(url);
      }
    }
    return urls;
  }
  function blankHeldAdSegments(textStr) {
    const now = Date.now();
    for (const url of getHeldAdSegmentUrls(textStr)) state.AdSegmentCache.set(url, now);
  }
  function backupPlaylistHasAds(textStr) {
    if (!hasAdTags(textStr)) return false;
    return !(state.LiveMarkerBreakEnd && state.SimulatedAdsDepth === 0 && getLiveMarkerAdOver(textStr, state.BackupLiveMarkerMinLive).over);
  }
  function getMatchedAdSignifiers(textStr) {
    return state.AdSignifiers.filter((s) => textStr.includes(s));
  }
  function matchesAdUrlPattern(url) {
    return state.AdSegmentURLPatterns.some((p) => url.includes(p));
  }
  function isKnownAdUrl(url) {
    return !!url && (state.AdSegmentCache.has(url) || matchesAdUrlPattern(url));
  }
  function isLowLatencyHint(line) {
    return line.startsWith("#EXT-X-TWITCH-PREFETCH:") || line.startsWith("#EXT-X-PRELOAD-HINT:");
  }
  function logPlaylistDiagnostics(textStr, brk) {
    if (!brk.LoggedAdAttributes) {
      const adAttrs = textStr.match(/X-TV-TWITCH-AD[A-Z-]*(?==")/g);
      if (adAttrs && adAttrs.length > 0) {
        brk.LoggedAdAttributes = true;
        debugLog("Ad tracking attributes seen: " + [...new Set(adAttrs)].join(", "));
      }
    }
    if (!brk.LoggedUnknownSignifiers) {
      const candidates = /* @__PURE__ */ new Set();
      for (const sm of textStr.matchAll(/EXT-X-DATERANGE:[^\n]*CLASS="(twitch-[^"]+)"/g)) {
        candidates.add('EXT-X-DATERANGE:CLASS="' + sm[1] + '"');
      }
      for (const sm of textStr.matchAll(/(SCTE35-[A-Z-]+|EXT-X-CUE-[A-Z-]+)/g)) {
        candidates.add(sm[1]);
      }
      const unknown = [...candidates].filter(
        (candidate) => !state.AdSignifiers.some((signifier) => signifier && candidate.includes(signifier)) &&
          !state.KnownNonAdSignifiers.some((signifier) => signifier && candidate.includes(signifier))
      );
      if (unknown.length > 0) {
        brk.LoggedUnknownSignifiers = true;
        debugLog(
          "Potential ad markers seen but not in AdSignifiers: " + unknown.join(", ") + " (candidates for future inclusion)"
        );
      }
    }
  }

  function pruneAdSegmentCache(streamInfo) {
    const now = Date.now();
    if (!streamInfo.LastAdCachePruneAt || now - streamInfo.LastAdCachePruneAt > AD_CACHE_PRUNE_INTERVAL_MS) {
      streamInfo.LastAdCachePruneAt = now;
      state.AdSegmentCache.forEach((value, key, map) => {
        if (value < now - AD_CACHE_ENTRY_TTL_MS) {
          map.delete(key);
        }
      });
      if (state.AdSegmentCache.size > AD_CACHE_MAX_ENTRIES) {
        let evicted = 0;
        for (const url of state.AdSegmentCache.keys()) {
          state.AdSegmentCache.delete(url);
          if (++evicted >= AD_CACHE_EVICT_BATCH_SIZE) break;
        }
        if (!streamInfo.LoggedAdCacheSize1k) {
          streamInfo.LoggedAdCacheSize1k = true;
          debugLog(
            "AdSegmentCache exceeded " + AD_CACHE_MAX_ENTRIES + " entries — evicted oldest " + evicted + " (now " + state.AdSegmentCache.size + ")"
          );
        }
      }
    }
  }

  function stripAdSegments(textStr, stripAllSegments, streamInfo, brk) {
    let hasStrippedAdSegments = false;
    let inCueOut = false;
    const liveMarkerOver = state.LiveMarkerBreakEnd && state.SimulatedAdsDepth === 0 && getLiveMarkerAdOver(textStr, state.MainLiveMarkerMinLive).over;
    if (liveMarkerOver) {
      blankHeldAdSegments(textStr);
    }
    const liveSegments = [];
    const lines = textStr.split(/\r?\n/);
    const newAdUrl = "https://twitch.tv";
    logPlaylistDiagnostics(textStr, brk);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes("EXT-X-CUE-OUT")) {
        if (!inCueOut) {
          debugLog("SCTE-35 CUE-OUT — ad boundary entered");
        }
        inCueOut = true;
      } else if (line.includes("EXT-X-CUE-IN")) {
        if (inCueOut) {
          debugLog("SCTE-35 CUE-IN — ad boundary exited");
        }
        inCueOut = false;
      }
      if (line.includes("X-TV-TWITCH-AD")) {
        lines[i] = line.replaceAll(state.TwitchAdUrlRewriteRegex, `$1${newAdUrl}$2`);
      }
      if (i < lines.length - 1 && line.startsWith("#EXTINF")) {
        const segmentUrl = lines[i + 1];
        const isLiveSegment = line.includes(",live");
        // A validated live marker supersedes a stale CUE-OUT that Twitch may retain in
        // the same rolling playlist. Earlier non-live ad segments remain blanked.
        if (liveMarkerOver && isLiveSegment) inCueOut = false;
        if (!isLiveSegment || stripAllSegments || state.AllSegmentsAreAdSegments || inCueOut) {
          if (!state.AdSegmentCache.has(segmentUrl)) {
            brk.StrippedSegments++;
          }
          state.AdSegmentCache.set(segmentUrl, Date.now());
          hasStrippedAdSegments = true;
        } else if (matchesAdUrlPattern(segmentUrl)) {
          debugLog("Ad segment detected via URL pattern: " + segmentUrl);
          state.AdSegmentCache.set(segmentUrl, Date.now());
          hasStrippedAdSegments = true;
          brk.StrippedSegments++;
        } else {
          liveSegments.push({ extinf: line, url: segmentUrl });
        }
      } else if (line.startsWith("#EXT-X-PART:")) {
        const partUriMatch = line.match(state.UriAttributeRegex);
        const partUri = partUriMatch ? partUriMatch[1] : "";
        if (isKnownAdUrl(partUri)) {
          state.AdSegmentCache.set(partUri, Date.now());
          lines[i] = "";
          hasStrippedAdSegments = true;
        }
      } else if (isLowLatencyHint(line)) {
        let hintUrl = "";
        if (line.startsWith("#EXT-X-TWITCH-PREFETCH:")) {
          hintUrl = line.substring("#EXT-X-TWITCH-PREFETCH:".length).trim();
        } else {
          const hintMatch = line.match(state.UriAttributeRegex);
          hintUrl = hintMatch ? hintMatch[1] : "";
        }
        if (isKnownAdUrl(hintUrl)) {
          state.AdSegmentCache.set(hintUrl, Date.now());
          hasStrippedAdSegments = true;
        }
      }
    }
    if (!hasStrippedAdSegments && hasAdTags(textStr) && !liveMarkerOver) {
      hasStrippedAdSegments = true;
    }
    if (hasStrippedAdSegments) {
      for (let i = 0; i < lines.length; i++) {
        if (isLowLatencyHint(lines[i])) {
          lines[i] = "";
        }
      }
    }
    if (liveSegments.length > 0) {
      brk.RecoverySegments = liveSegments.slice(-6);
      brk.RecoverySegmentsAt = Date.now();
      const seq = parseInt((textStr.match(/#EXT-X-MEDIA-SEQUENCE:(\d+)/) || [])[1], 10);
      if (!Number.isNaN(seq)) {
        brk.RecoveryStartSeq = seq + Math.max(0, liveSegments.length - brk.RecoverySegments.length);
      }
    }
    if (hasStrippedAdSegments && liveSegments.length === 0) {
      brk.ConsecutiveAllStrippedPolls++;
      brk.TotalAllStrippedPolls++;
      if (!brk.FreezeStartedAt) brk.FreezeStartedAt = Date.now();
      const snapshotAge = streamInfo.LastCleanNativePlaylistAt ? Date.now() - streamInfo.LastCleanNativePlaylistAt : Infinity;
      const recentReloadReentry = streamInfo.LastPlayerReload && Date.now() - streamInfo.LastPlayerReload < RECENT_NATIVE_RELOAD_GUARD_MS;
      if (streamInfo.LastCleanNativeM3U8 && snapshotAge <= 1500 && !recentReloadReentry && !hasAdTags(streamInfo.LastCleanNativeM3U8)) {
        debugLog(
          "All segments stripped — reusing last clean native playlist (" + snapshotAge + "ms old)"
        );
        brk.IsStripping = hasStrippedAdSegments;
        return streamInfo.LastCleanNativeM3U8;
      }
      // Never replay old recovery segments: URLs can expire, and replaying the same
      // cached seconds during an all-ad break makes the video loop instead of holding.
      const recoveryAgeMs = Date.now() - (brk.RecoverySegmentsAt || 0);
      if (brk.RecoverySegments.length > 0 && recoveryAgeMs > 30000) {
        if (!brk.LoggedStaleRecoverySegmentsThisBreak) {
          brk.LoggedStaleRecoverySegmentsThisBreak = true;
          debugLog("Recovery segments are " + Math.round(recoveryAgeMs / 1000) + "s old — not replaying them");
        }
        brk.RecoverySegments = [];
        brk.RecoveryStartSeq = void 0;
      }
      // When every backup session has ads, replaying the last clean fragments only
      // repeats the same few seconds. Let the player hold its current frame until a
      // genuinely clean live playlist arrives.
      if (brk.AllBackupsAdLaden && brk.RecoverySegments.length > 0) {
        if (!brk.LoggedNoRecoveryReplayThisBreak) {
          brk.LoggedNoRecoveryReplayThisBreak = true;
          debugLog("Not replaying recovery segments — every backup type carries ads; holding the current frame until a clean stream appears");
        }
        brk.RecoverySegments = [];
        brk.RecoveryStartSeq = void 0;
      }
      if (brk.RecoverySegments.length > 0) {
        debugLog(
          "All segments stripped — restoring " + brk.RecoverySegments.length + " recovery segments"
        );
        if (brk.RecoveryStartSeq !== void 0) {
          for (let j = 0; j < lines.length; j++) {
            if (lines[j].startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
              lines[j] = "#EXT-X-MEDIA-SEQUENCE:" + brk.RecoveryStartSeq;
              break;
            }
          }
        }
        for (let j = 0; j < brk.RecoverySegments.length; j++) {
          lines.push(brk.RecoverySegments[j].extinf);
          lines.push(brk.RecoverySegments[j].url);
        }
      }
    } else if (liveSegments.length > 0) {
      brk.ConsecutiveAllStrippedPolls = 0;
    }
    brk.IsStripping = hasStrippedAdSegments;
    pruneAdSegmentCache(streamInfo);
    return lines.join("\n");
  }

  // src/worker/post.ts
  function postToPage(message) {
    postMessage(message);
  }

  // src/worker/gql.ts
  var pendingFetchRequests = /* @__PURE__ */ new Map();
  function randomDeviceId() {
    const chars = "abcdefghijklmnopqrstuvwxyz0123456789";
    let id = "";
    for (let i = 0; i < 32; i++) {
      id += chars.charAt(Math.floor(Math.random() * chars.length));
    }
    return id;
  }
  function parseBackupCandidate(candidate) {
    const raw = String(candidate || "");
    let playerType = raw;
    let platform = raw === "autoplay" ? "android" : "web";
    const dash = raw.lastIndexOf("-");
    const suffix = dash > 0 ? raw.slice(dash + 1).toLowerCase() : "";
    if (suffix === "android" || suffix === "ps4") {
      platform = suffix;
      playerType = raw.slice(0, dash);
    }
    return { playerType, platform, hasPlatformSuffix: playerType !== raw };
  }
  function backupCacheKey(playerType, signedOut) {
    return (signedOut ? "signed-out|" : "signed-in|") + playerType;
  }
  function backupContaminationKey(playerType, signedOut) {
    return backupCacheKey(playerType, signedOut);
  }
  function getAccessToken(channelName, candidate, signedOutDeviceId) {
    const parsed = parseBackupCandidate(candidate);
    const body = {
      operationName: "PlaybackAccessToken",
      variables: {
        isLive: true,
        login: channelName,
        isVod: false,
        vodID: "",
        playerType: parsed.playerType,
        platform: parsed.platform
      },
      extensions: {
        persistedQuery: {
          version: 1,
          sha256Hash: "ed230aa1e33e07eebb8928504583da78a5173989fadfb1ac94be06a04f3cdbe9"
        }
      }
    };
    return gqlRequest(body, signedOutDeviceId);
  }
  function gqlRequest(body, signedOutDeviceId) {
    if (!state.GQLDeviceID) {
      state.GQLDeviceID = randomDeviceId();
    }
    const headers = signedOutDeviceId ? {
      "Client-ID": state.ClientID,
      "X-Device-Id": signedOutDeviceId,
      ...state.ClientVersion && { "Client-Version": state.ClientVersion }
    } : {
      "Client-ID": state.ClientID,
      "X-Device-Id": state.GQLDeviceID,
      // Omitted when logged out: an undefined value would go out as the literal header "Authorization: undefined".
      ...state.AuthorizationHeader && { Authorization: state.AuthorizationHeader },
      ...state.ClientIntegrityHeader && { "Client-Integrity": state.ClientIntegrityHeader },
      ...state.ClientVersion && { "Client-Version": state.ClientVersion },
      ...state.ClientSession && { "Client-Session-Id": state.ClientSession }
    };
    return new Promise((resolve, reject) => {
      const requestId = Math.random().toString(36).substring(2, 15);
      const fetchRequest = {
        id: requestId,
        url: "https://gql.twitch.tv/gql",
        options: {
          method: "POST",
          body: JSON.stringify(body),
          headers
        }
      };
      const timeoutId = setTimeout(() => {
        if (pendingFetchRequests.has(requestId)) {
          pendingFetchRequests.delete(requestId);
          reject(new Error("FetchRequest timed out"));
        }
      }, 15e3);
      pendingFetchRequests.set(requestId, {
        resolve,
        reject,
        timeoutId
      });
      postToPage({
        key: "FetchRequest",
        value: fetchRequest
      });
    });
  }

  // src/worker/ad-break.ts
  var AD_END_CLEAN_POLLS = 3;
  var AD_END_MAX_WAIT_MS = 12e3;
  function createAdBreak(textStr) {
    const podLengthMatch = textStr.match(/X-TV-TWITCH-AD-POD-LENGTH="(\d+)"/);
    return {
      StartedAt: Date.now(),
      IsMidroll: false,
      PodLength: podLengthMatch ? parseInt(podLengthMatch[1], 10) : 1,
      // Twitch sets these only on real ads, unlike some AdSignifiers matches.
      HasConfirmedAdAttrs: textStr.includes("X-TV-TWITCH-AD-AD-SESSION-ID") || textStr.includes("X-TV-TWITCH-AD-RADS-TOKEN"),
      End: null,
      Path: "probing",
      IsStripping: false,
      StrippedSegments: 0,
      RecoverySegments: [],
      RecoveryStartSeq: void 0,
      RecoverySegmentsAt: 0,
      AllBackupsAdLaden: false,
      LoggedNoRecoveryReplayThisBreak: false,
      LoggedStaleRecoverySegmentsThisBreak: false,
      FreezeStartedAt: 0,
      ConsecutiveAllStrippedPolls: 0,
      TotalAllStrippedPolls: 0,
      ActiveBackupPlayerType: null,
      ActiveBackupSignedOut: null,
      LastCommittedBackupPlayerType: null,
      LastCommittedBackupSignedOut: null,
      LoggedBackupLoginSwitchThisBreak: false,
      LoggedBackupLoginWinThisBreak: false,
      LoggedAllBackupsAdLadenThisBreak: false,
      FailedBackupPlayerTypes: /* @__PURE__ */ new Map(),
      ContaminatedTypes: /* @__PURE__ */ new Set(),
      UnusableBackupPlayerTypes: /* @__PURE__ */ new Set(),
      PipFailoverStartedAt: 0,
      LoggedPipFailoverReloadHold: false,
      CycleRescued: false,
      EarlyReload: { phase: "armed", notBefore: 0 },
      EarlyReloadCount: 0,
      EarlyReloadAtPoll: 0,
      CodecSwapTried: false,
      RequestedAds: /* @__PURE__ */ new Set(),
      SpoofedAdIds: /* @__PURE__ */ new Set(),
      LoggedAdAttributes: false,
      LoggedUnknownSignifiers: false,
      LoggedContamReorder: false,
      LoggedEarlyReloadHeld: false,
      SignedOutDeviceId: randomDeviceId(),
      SignedOutRefusals: 0,
      LoggedSignedOutTokens: false
    };
  }
  function onAdPoll(brk) {
    if (brk.End && Date.now() - brk.End.since < AD_END_MAX_WAIT_MS) {
      brk.End.bounces++;
      brk.End.cleanPolls = 0;
    } else {
      brk.End = null;
    }
  }
  function onAdFreePoll(brk, hasLiveSegments) {
    if (!brk.End) {
      brk.End = { since: Date.now(), cleanPolls: 0, bounces: 0 };
    }
    brk.End.cleanPolls++;
    if (brk.End.cleanPolls >= AD_END_CLEAN_POLLS) return "clean-polls";
    if (!hasLiveSegments) return "no-live-segments";
    if (Date.now() - brk.End.since >= AD_END_MAX_WAIT_MS) return "max-wait";
    return null;
  }
  function decideBreakEndAction(streamInfo, brk, settings) {
    const codecSwapped = streamInfo.CodecSwap !== "native";
    if (brk.StrippedSegments === 0) {
      const committed = brk.LastCommittedBackupPlayerType;
      if (isLowQualityPlayerType(committed)) {
        return { action: "reload", kind: "early", reason: committed + " (360p) — restoring Source quality" };
      }
      if (committed || codecSwapped) {
        const what = committed || "codec swap";
        return settings.SoftReloadNoStrip ? {
          action: "reload",
          kind: "post-ad",
          reason: what + " — soft, nothing was stripped (SoftReloadNoStrip)"
        } : {
          action: "reload",
          kind: "early",
          reason: what + " — flushing MediaSource to prevent A/V desync accumulation"
        };
      }
      return { action: "none" };
    }
    if (codecSwapped) {
      return { action: "reload", kind: "early", reason: "leaving the codec swap" };
    }
    // A clean cycle switch after at most two fully stripped playlists has already
    // moved the player onto a healthy backup. Longer strip/freeze cycles can leave
    // stale or replayed MediaSource segments behind, so flush the player at break end.
    if (cycleRescuedCleanly(brk)) {
      return { action: "pause-play" };
    }
    if (settings.ReloadPlayerAfterAd) {
      return { action: "reload", kind: "early", reason: "segments were stripped — flushing MediaSource after a prolonged freeze" };
    }
    return { action: "pause-play" };
  }
  function cycleRescuedCleanly(brk) {
    return brk.CycleRescued && brk.TotalAllStrippedPolls <= 2 && brk.EarlyReloadCount === 0;
  }

  // src/worker/reload.ts
  var nextRequestId = 1;
  var pendingReloads = /* @__PURE__ */ new Map();
  function requestReload(kind, onOutcome2) {
    if (!onOutcome2) {
      postToPage({ key: "ReloadPlayer", kind });
      return 0;
    }
    const requestId = nextRequestId++;
    pendingReloads.set(requestId, onOutcome2);
    postToPage({ key: "ReloadPlayer", kind, requestId });
    return requestId;
  }
  function settleReload(requestId, outcome) {
    const onOutcome2 = pendingReloads.get(requestId);
    if (!onOutcome2) return;
    pendingReloads.delete(requestId);
    onOutcome2(outcome);
  }

  // src/worker/early-reload.ts
  var REQUEST_TIMEOUT_MS = 1e4;
  var EARLY_RELOAD_MIN_GAP_MS = 8e3;
  var PIP_SOURCE_FAILOVER_GRACE_MS = 12e3;
  function stepEarlyReload(brk, pathLabel, canFire = true) {
    const er = brk.EarlyReload;
    if (er.phase === "reloaded") {
      if (!brk.IsStripping) {
        debugLog("Early reload result" + pathLabel + ": clean — freeze ended");
      } else if (brk.ConsecutiveAllStrippedPolls === 0) {
        debugLog("Early reload result" + pathLabel + ": partial — some live segments returned");
      } else {
        debugLog("Early reload result" + pathLabel + ": still ads — continuing recovery loop");
      }
      brk.EarlyReload = { phase: "armed", notBefore: er.at + EARLY_RELOAD_MIN_GAP_MS };
    } else if (er.phase === "requested" && Date.now() - er.at > REQUEST_TIMEOUT_MS) {
      debugLog("Early reload request unanswered — re-arming");
      brk.EarlyReload = { phase: "armed", notBefore: 0 };
    }
    if (canFire) {
      maybeFire(brk, pathLabel);
    }
  }
  function maybeFire(brk, pathLabel) {
    const recoverySize = brk.RecoverySegments.length;
    const recoveryThin = recoverySize < 3;
    const maxEarlyReloads = Math.max(recoveryThin ? 2 : 1, brk.PodLength);
    const effectiveThreshold = recoveryThin ? 1 : state.EarlyReloadPollThreshold;
    if (brk.EarlyReload.phase !== "armed" || Date.now() < brk.EarlyReload.notBefore || state.EarlyReloadPollThreshold <= 0 || brk.ConsecutiveAllStrippedPolls < effectiveThreshold || brk.EarlyReloadCount >= maxEarlyReloads) {
      return;
    }
    if (brk.PipFailoverStartedAt &&
        Date.now() - brk.PipFailoverStartedAt < PIP_SOURCE_FAILOVER_GRACE_MS) {
      if (!brk.LoggedPipFailoverReloadHold) {
        brk.LoggedPipFailoverReloadHold = true;
        debugLog("Early reload held — PIP failed and Source candidates are being searched; giving the Source fallback time to take over");
      }
      return;
    }
    if (brk.AllBackupsAdLaden) {
      if (!brk.LoggedEarlyReloadHeld) {
        brk.LoggedEarlyReloadHeld = true;
        debugLog("Early reload held" + pathLabel + " — every tested backup session has ads; a new player session would not help, so waiting for a clean stream");
      }
      return;
    }
    const committed = brk.LastCommittedBackupPlayerType;
    const committedKey = committed ? backupContaminationKey(committed, brk.LastCommittedBackupSignedOut === true) : null;
    if (committed && brk.ContaminatedTypes.has(committedKey)) {
      if (!brk.LoggedEarlyReloadHeld) {
        brk.LoggedEarlyReloadHeld = true;
        debugLog(
          "Early reload held" + pathLabel + " — every backup type had ads (" + committed + " committed as last resort), so a new session would too; holding the backup"
        );
      }
      return;
    }
    brk.EarlyReloadCount++;
    brk.EarlyReloadAtPoll = brk.TotalAllStrippedPolls || brk.ConsecutiveAllStrippedPolls;
    const reason = recoveryThin ? " (thin recovery cache: " + recoverySize + " segments)" : "";
    debugLog(
      "Early reload triggered" + pathLabel + " — " + brk.ConsecutiveAllStrippedPolls + " consecutive all-stripped polls" + reason + " [" + brk.EarlyReloadCount + "/" + maxEarlyReloads + "]"
    );
    const at = Date.now();
    const pending = { phase: "requested", requestId: 0, at };
    brk.EarlyReload = pending;
    pending.requestId = requestReload("early", (outcome) => onOutcome(brk, pending.requestId, outcome));
  }
  function onOutcome(brk, requestId, outcome) {
    const er = brk.EarlyReload;
    if (er.phase !== "requested" || er.requestId !== requestId) return;
    if (outcome === "reloaded") {
      brk.EarlyReload = { phase: "reloaded", at: Date.now() };
    } else if (outcome === "skipped-healthy") {
      brk.EarlyReloadCount = Math.max(0, brk.EarlyReloadCount - 1);
      brk.EarlyReload = { phase: "armed", notBefore: 0 };
      debugLog("Early reload skipped by main thread (player healthy) — re-armed, budget refunded");
    } else {
      brk.EarlyReload = { phase: "armed", notBefore: 0 };
    }
  }

  // src/worker/playlist.ts
  function parseAttributes(str) {
    if (!str) return {};
    if (str.charCodeAt(0) === 35) {
      const idx = str.indexOf(":");
      if (idx !== -1) str = str.slice(idx + 1);
    }
    return Object.fromEntries(
      str.split(/(?:^|,)((?:[^=]*)=(?:"[^"]*"|[^,]*))/).filter(Boolean).map((x) => {
        const idx = x.indexOf("=");
        const key = x.substring(0, idx);
        const value = x.substring(idx + 1);
        const num = Number(value);
        return [key, Number.isNaN(num) ? value.startsWith('"') ? JSON.parse(value) : value : num];
      })
    );
  }
  function getServerTimeFromM3u8(encodingsM3u8) {
    if (state.V2API) {
      const matches2 = encodingsM3u8.match(/#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE="([^"]+)"/);
      return matches2 && matches2.length > 1 ? matches2[1] : null;
    }
    const matches = encodingsM3u8.match(/SERVER-TIME="([0-9.]+)"/);
    return matches && matches.length > 1 ? matches[1] : null;
  }
  function replaceServerTimeInM3u8(encodingsM3u8, newServerTime) {
    if (state.V2API) {
      return newServerTime ? encodingsM3u8.replace(
        /(#EXT-X-SESSION-DATA:DATA-ID="SERVER-TIME",VALUE=")[^"]+(")/,
        `$1${newServerTime}$2`
      ) : encodingsM3u8;
    }
    return newServerTime ? encodingsM3u8.replace(/(SERVER-TIME=")[0-9.]+"/, `SERVER-TIME="${newServerTime}"`) : encodingsM3u8;
  }
  function videoCodecFamily(codecs) {
    if (!codecs) return "unknown";
    const parts = String(codecs).toLowerCase().split(",");
    for (let i = 0; i < parts.length; i++) {
      const c = parts[i].trim();
      if (c.startsWith("avc")) return "avc";
      if (c.startsWith("hev") || c.startsWith("hvc")) return "hevc";
      if (c.startsWith("av0")) return "av1";
    }
    return "unknown";
  }
  function isEnhancedCodec(codecs) {
    const family = videoCodecFamily(codecs);
    return family === "hevc" || family === "av1";
  }
  function resolutionArea(resolution) {
    const [width, height] = resolution.split("x").map(Number);
    return width * height;
  }
  function getStreamVariantForResolution(encodingsM3u8, resolutionInfo) {
    const encodingsLines = encodingsM3u8.split(/\r?\n/);
    const variants = [];
    for (let i = 0; i < encodingsLines.length - 1; i++) {
      const nextLine = encodingsLines[i + 1]?.trim();
      if (encodingsLines[i].startsWith("#EXT-X-STREAM-INF") && nextLine && !nextLine.startsWith("#") && (nextLine.includes(".m3u8") || nextLine.includes("://"))) {
        const attributes = parseAttributes(encodingsLines[i]);
        if (attributes["RESOLUTION"]) {
          variants.push({
            url: encodingsLines[i + 1],
            resolution: attributes["RESOLUTION"],
            frameRate: attributes["FRAME-RATE"],
            codecs: attributes["CODECS"] || ""
          });
        }
      }
    }
    const family = videoCodecFamily(resolutionInfo.Codecs);
    const sameFamily = family === "unknown" ? [] : variants.filter((v) => videoCodecFamily(v.codecs) === family);
    const candidates = sameFamily.length > 0 ? sameFamily : variants;
    const targetArea = resolutionArea(resolutionInfo.Resolution);
    let closest = null;
    let closestDifference = Infinity;
    for (const v of candidates) {
      if (v.resolution === resolutionInfo.Resolution && v.frameRate === resolutionInfo.FrameRate) {
        return { url: v.url, codecs: v.codecs };
      }
      const difference = Math.abs(resolutionArea(v.resolution) - targetArea);
      if (difference < closestDifference) {
        closest = v;
        closestDifference = difference;
      }
    }
    return closest ? { url: closest.url, codecs: closest.codecs } : null;
  }
  function isCodecMismatch(playerCodecs, backupCodecs) {
    if (isEnhancedCodec(playerCodecs)) {
      return videoCodecFamily(backupCodecs) !== videoCodecFamily(playerCodecs);
    }
    return isEnhancedCodec(backupCodecs);
  }
  function* parseMasterVariants(encodingsM3u8) {
    const lines = encodingsM3u8.split(/\r?\n/);
    for (let i = 0; i < lines.length - 1; i++) {
      if (!lines[i].startsWith("#EXT-X-STREAM-INF") || !lines[i + 1].includes(".m3u8")) {
        continue;
      }
      const attributes = parseAttributes(lines[i]);
      const resolution = attributes["RESOLUTION"];
      yield {
        url: lines[i + 1],
        resolution: resolution ? {
          Resolution: resolution,
          FrameRate: attributes["FRAME-RATE"],
          Codecs: attributes["CODECS"] || "",
          // Copied onto the rewritten line by buildAvcOnlyMaster, so it references media
          // groups the AVC variant carries.
          Audio: attributes["AUDIO"] || "",
          Video: attributes["VIDEO"] || "",
          Subtitles: attributes["SUBTITLES"] || "",
          Url: lines[i + 1]
        } : null
      };
    }
  }
  function replaceOrAppendStreamInfAttr(line, key, value) {
    if (typeof value !== "string" || !value) return line;
    const escaped = value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
    const next = key + '="' + escaped + '"';
    const pattern = new RegExp("(^|,)" + key + '=("[^"]*"|[^,]*)');
    return pattern.test(line) ? line.replace(pattern, "$1" + next) : line + "," + next;
  }
  function buildAvcOnlyMaster(encodingsM3u8, variants) {
    const avcVariants = variants.filter((v) => videoCodecFamily(v.Codecs) === "avc");
    if (avcVariants.length === 0 || !variants.some((v) => isEnhancedCodec(v.Codecs))) {
      return null;
    }
    const lines = encodingsM3u8.split(/\r?\n/);
    for (let i = 0; i < lines.length - 1; i++) {
      if (!lines[i].startsWith("#EXT-X-STREAM-INF")) {
        continue;
      }
      const attributes = parseAttributes(lines[i]);
      if (!isEnhancedCodec(attributes["CODECS"])) {
        continue;
      }
      const oldResolution = attributes["RESOLUTION"];
      const targetArea = resolutionArea(oldResolution);
      let target = null;
      let closestDiff = Infinity;
      for (const candidate of avcVariants) {
        const diff = Math.abs(resolutionArea(candidate.Resolution) - targetArea);
        if (diff < closestDiff) {
          closestDiff = diff;
          target = candidate;
        }
      }
      if (!target) continue;
      debugLog(
        "ModifiedM3U8 swap " + attributes["CODECS"] + " to " + target.Codecs + " oldRes:" + oldResolution + " newRes:" + target.Resolution
      );
      lines[i] = lines[i].replace(/CODECS="[^"]+"/, `CODECS="${target.Codecs}"`);
      lines[i] = replaceOrAppendStreamInfAttr(lines[i], "AUDIO", target.Audio);
      lines[i] = replaceOrAppendStreamInfAttr(lines[i], "VIDEO", target.Video);
      lines[i] = replaceOrAppendStreamInfAttr(lines[i], "SUBTITLES", target.Subtitles);
      lines[i + 1] = target.Url + " ".repeat(i + 1);
    }
    return lines.join("\n");
  }

  // src/worker/spoof.ts
  var loggedNoMatch = false;
  var loggedNoToken = false;
  var loggedBadStatus = false;
  function notifyAdComplete(textStr, brk) {
    try {
      const matches = [...textStr.matchAll(/#EXT-X-DATERANGE:(ID="stitched-ad-[^\n]+)\n/g)];
      if (matches.length === 0) {
        if (!loggedNoMatch) {
          loggedNoMatch = true;
          const dateRangeLine = textStr.match(/#EXT-X-DATERANGE:[^\n]{0,200}/);
          debugLog(
            "notifyAdComplete: no stitched-ad DATERANGE match. Sample DATERANGE: " + (dateRangeLine ? dateRangeLine[0] : "none found")
          );
        }
        return;
      }
      const spoofedSet = brk.SpoofedAdIds;
      const podLenMatch = textStr.match(/X-TV-TWITCH-AD-POD-LENGTH="(\d+)"/);
      const podLength = podLenMatch ? parseInt(podLenMatch[1], 10) : matches.length;
      if (spoofedSet.size >= podLength) {
        return;
      }
      let newSpoofed = 0;
      let firstRollType = "";
      let podCompleteSent = false;
      for (let i = 0; i < matches.length; i++) {
        const idMatch = matches[i][1].match(/^ID="([^"]+)"/);
        const stitchedAdId = idMatch ? idMatch[1] : "";
        if (stitchedAdId && spoofedSet.has(stitchedAdId)) {
          continue;
        }
        const attr = parseAttributes(matches[i][1]);
        const radToken = attr["X-TV-TWITCH-AD-RADS-TOKEN"];
        if (!radToken) {
          if (i === 0 && !loggedNoToken) {
            loggedNoToken = true;
            debugLog(
              "notifyAdComplete: matched DATERANGE but no RADS token. Attributes: " + Object.keys(attr).join(", ")
            );
          }
          continue;
        }
        const rollType = (attr["X-TV-TWITCH-AD-ROLL-TYPE"] || "").toLowerCase();
        if (!firstRollType) firstRollType = rollType;
        const adPosition = parseInt(attr["X-TV-TWITCH-AD-POD-POSITION"] || String(i), 10);
        const adDuration = parseInt(attr["X-TV-TWITCH-AD-DURATION"] || "0", 10) || 0;
        const payload = {
          stitched: true,
          ad_id: stitchedAdId,
          roll_type: rollType,
          creative_id: attr["X-TV-TWITCH-AD-CREATIVE-ID"] || "",
          order_id: attr["X-TV-TWITCH-AD-ORDER-ID"] || "",
          line_item_id: attr["X-TV-TWITCH-AD-LINE-ITEM-ID"] || "",
          player_mute: false,
          player_volume: 1,
          visible: true,
          duration: adDuration,
          ad_position: adPosition,
          total_ads: podLength
        };
        const makePacket = (event, extra) => ({
          operationName: "ClientSideAdEventHandling_RecordAdEvent",
          variables: {
            input: { eventName: event, eventPayload: JSON.stringify({ ...payload, ...extra }), radToken }
          },
          extensions: {
            persistedQuery: {
              version: 1,
              sha256Hash: "7e6c69e6eb59f8ccb97ab73686f3d8b7d85a72a0298745ccd8bfc68e4054ca5b"
            }
          }
        });
        if (stitchedAdId) spoofedSet.add(stitchedAdId);
        const batch = [
          makePacket("video_ad_impression"),
          makePacket("video_ad_quartile_complete", { quartile: 1 }),
          makePacket("video_ad_quartile_complete", { quartile: 2 }),
          makePacket("video_ad_quartile_complete", { quartile: 3 }),
          makePacket("video_ad_quartile_complete", { quartile: 4 })
        ];
        if (spoofedSet.size === podLength) {
          batch.push(makePacket("video_ad_pod_complete"));
          podCompleteSent = true;
        }
        gqlRequest(batch).then((response) => {
          if (response && response.status !== 200 && !loggedBadStatus) {
            loggedBadStatus = true;
            debugLog(
              "notifyAdComplete: GQL response status " + response.status + " — spoof may be rejected/rate-limited"
            );
          }
        }).catch((error) => {
          debugLog("Ad completion beacon request failed: " + (error && error.message || error));
        });
        newSpoofed++;
      }
      if (newSpoofed > 0) {
        const total = spoofedSet.size;
        const src = brk.ActiveBackupPlayerType || "primary";
        debugLog(
          "Spoofed ad completion for " + newSpoofed + " new ad(s) (" + total + "/" + podLength + " pod) — roll: " + firstRollType + ", src: " + src + ", pod-complete: " + (podCompleteSent ? "yes" : "no")
        );
      }
    } catch (err) {
      debugLog("Ad completion spoof failed: " + err.message);
    }
  }

  // src/worker/m3u8.ts
  // The worker applies the shared bypass set serialized through __vaftShared.
  function isManuallyBypassedChannelName(channelName) {
    return typeof channelName === "string" &&
      __vaftShared.manuallyBypassedChannels.includes(channelName.toLowerCase());
  }
  var POST_AD_REENTRY_GUARD_MS = 8e3;
  var STICKY_ESCAPE_POLLS = 4;
  async function processM3U8(url, textStr, realFetch) {
    const streamInfo = state.StreamInfosByUrl[url];
    if (!streamInfo || isManuallyBypassedChannelName(streamInfo.ChannelName)) {
      return textStr;
    }
    streamInfo.LastSeenAt = Date.now();
    if (streamInfo.ReloadPending) {
      streamInfo.ReloadPending = false;
      streamInfo.LastPlayerReload = Date.now();
    }
    if (!streamInfo.LoggedOfflineTransition && textStr.includes("#EXT-X-ENDLIST") && !textStr.includes("#EXTINF:")) {
      streamInfo.LoggedOfflineTransition = true;
      debugLog(
        "Stream ended / offline shape detected — m3u8 has #EXT-X-ENDLIST with no segments. Possible Twitch detection response, broadcaster ended stream, or natural end-of-broadcast"
      );
    }
    if (!streamInfo.HasCheckedUnknownTags) {
      streamInfo.HasCheckedUnknownTags = true;
      const unknownAdTags = textStr.match(/#EXT[^:\n]*(?:ad|cue|scte|sponsor)[^:\n]*/gi);
      if (unknownAdTags) {
        const unknown = unknownAdTags.filter((t) => !state.AdSignifiers.some((s) => s && t.includes(s)));
        if (unknown.length > 0) {
          debugLog("Unknown ad-related tags found: " + [...new Set(unknown)].join(", "));
        }
      }
    }
    const rawAdTags = hasAdTags(textStr) || state.SimulatedAdsDepth > 0;
    const liveMarker = state.LiveMarkerBreakEnd && state.SimulatedAdsDepth === 0
      ? getLiveMarkerAdOver(textStr, state.MainLiveMarkerMinLive)
      : { over: false, trailingLive: 0, resumeMs: 0 };
    const liveMarkerResumed = rawAdTags && liveMarker.over;
    const haveAdTags = rawAdTags && !liveMarkerResumed;
    if (liveMarkerResumed) {
      blankHeldAdSegments(textStr);
      textStr = textStr.replace(/^#EXT-X-START:[^\r\n]*(?:\r?\n|$)/gm, "");
      const activeBreak = streamInfo.Break;
      if (activeBreak && !activeBreak.LoggedLiveMarkerResume) {
        activeBreak.LoggedLiveMarkerResume = true;
        debugLog("Live marker resumed after stitched ad — " + liveMarker.trailingLive + " trailing live segments; blanking leftover ad segments and ending the break without waiting for stale ad tags");
      }
    }
    if (haveAdTags) {
      return handleAdPoll(streamInfo, url, textStr, realFetch);
    }
    const brk = streamInfo.Break;
    if (brk) {
      if (brk.ActiveBackupPlayerType && streamInfo.LastServedPlaylist) {
        textStr = alignPlaylistMediaSequence(textStr, streamInfo.LastServedPlaylist, "native-return", brk);
      }
      handleAdFreePoll(streamInfo, brk, textStr);
    } else {
      streamInfo.LastServedPlaylist = null;
      if (textStr.indexOf("#EXTINF") !== -1) {
        streamInfo.LastCleanNativeM3U8 = textStr;
        streamInfo.LastCleanNativePlaylistAt = Date.now();
      }
    }
    postBanner(streamInfo);
    return textStr;
  }
  async function handleAdPoll(streamInfo, url, textStr, realFetch) {
    let brk = streamInfo.Break;
    const isMidroll = textStr.includes('"MIDROLL"') || textStr.includes('"midroll"');
    if (brk) {
      onAdPoll(brk);
      brk.IsMidroll = isMidroll;
    } else {
      brk = streamInfo.Break = createAdBreak(textStr);
      streamInfo.LastServedPlaylist = null;
      brk.IsMidroll = isMidroll;
      debugLog(
        "Ad detected — type: " + (isMidroll ? "midroll" : "preroll") + ", channel: " + streamInfo.ChannelName + ", pod: " + brk.PodLength + " ad(s) (~" + brk.PodLength * 30 + "s expected), signifiers: " + getMatchedAdSignifiers(textStr).join(", ")
      );
      postToPage({
        key: "UpdateAdBlockBanner",
        isMidroll,
        hasAds: true,
        isStrippingAdSegments: false
      });
    }
    if (!state.DisableAdSpoofing) {
      const spoofBreak = brk;
      setTimeout(() => notifyAdComplete(textStr, spoofBreak), 0);
    }
    const lines = textStr.split(/\r?\n/);
    if (!brk.IsMidroll) {
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (line.startsWith("#EXTINF") && lines.length > i + 1) {
          if (!line.includes(",live") && !brk.RequestedAds.has(lines[i + 1])) {
            brk.RequestedAds.add(lines[i + 1]);
            fetch(lines[i + 1]).then((response) => response.blob()).catch(() => {
            });
            break;
          }
        }
      }
    }
    const currentResolution = streamInfo.Urls[url];
    if (!currentResolution) {
      debugLog("Ads will leak due to missing resolution info for " + url);
      return stripAdSegments(textStr, false, streamInfo, brk);
    }
    const isEnhanced = isEnhancedCodec(currentResolution.Codecs);
    const codecSwapStarted = isEnhanced && maybeStartCodecSwap(streamInfo, brk);
    if (state.PreferLowQualityBackup && brk.Path === "sticky-csai" && brk.ConsecutiveAllStrippedPolls >= STICKY_ESCAPE_POLLS) {
      const stuckPolls = brk.ConsecutiveAllStrippedPolls;
      const earlyReloadInfo = brk.EarlyReloadCount + "/" + Math.max(1, brk.PodLength);
      debugLog(
        "Sticky CSAI escape hatch — stuck " + stuckPolls + " polls (~" + stuckPolls * 2 + "s), EarlyReloadCount=" + earlyReloadInfo + ", recovery cache=" + brk.RecoverySegments.length + " segments, falling through to backup search"
      );
      brk.Path = "escaped";
    }
    if (brk.Path === "sticky-csai" && streamInfo.CodecSwap === "native") {
      textStr = stripAdSegments(textStr, false, streamInfo, brk);
      stepEarlyReload(brk, " (sticky path)");
      postBanner(streamInfo, null);
      return textStr;
    }
    const hasNonLiveSegment = lines.some((line) => line.startsWith("#EXTINF") && !line.includes(",live"));
    if (brk.Path === "probing" && !hasNonLiveSegment && streamInfo.CodecSwap === "native" && !state.BackupSwapFirst) {
      brk.Path = "sticky-csai";
      debugLog("CSAI fast path — all segments live, skipping backup search");
      textStr = stripAdSegments(textStr, false, streamInfo, brk);
      postBanner(streamInfo, null);
      return textStr;
    }
    let backup = null;
    const activeFallback = streamInfo.ActiveFallbackBackup;
    let activeFallbackAbandoned = false;
    if (activeFallback && activeFallback.brk === brk) {
      const activeIsSource = !isLowQualityPlayerType(activeFallback.playerType);
      const readySource = activeIsSource || streamInfo.SourceDiscoveryBusy ? null : getBestSourceDiscoveryCandidate(streamInfo);
      if (readySource) {
        const sourceKey = backupCacheKey(readySource.playerType, readySource.signedOut);
        const sourceEncodings = streamInfo.BackupEncodingsM3U8Cache[sourceKey];
        const sourceCandidate = sourceEncodings
          ? await fetchBackupPlaylist(sourceEncodings, readySource.playerType, currentResolution, realFetch)
          : null;
        if (streamInfo.Break !== brk || streamInfo.ActiveFallbackBackup !== activeFallback) {
          return stripAdSegments(textStr, false, streamInfo, brk);
        }
        const sourceHasAds = sourceCandidate && backupPlaylistHasAds(sourceCandidate.m3u8);
        const sourceRejectionReason = getBackupPlaylistRejectionReason(sourceCandidate, currentResolution);
        const sourceValid = !sourceRejectionReason;
        const sourceConfirmation = sourceValid
          ? await confirmStableBackupPlaylist(sourceCandidate, sourceEncodings, readySource.playerType, currentResolution, realFetch)
          : null;
        if (streamInfo.Break !== brk || streamInfo.ActiveFallbackBackup !== activeFallback) {
          return stripAdSegments(textStr, false, streamInfo, brk);
        }
        if (sourceValid && sourceConfirmation && sourceConfirmation.candidate) {
          const confirmedSource = sourceConfirmation.candidate;
          if (hasAdTags(confirmedSource.m3u8)) blankHeldAdSegments(confirmedSource.m3u8);
          backup = { ...confirmedSource, signedOut: readySource.signedOut, searchStartedAt: Date.now(), coldTokenFetches: 0 };
          debugLog("Source candidate (" + readySource.playerType + ", " + loginLabel(readySource.signedOut) + ") passed two fresh playlist checks — upgrading from 360p");
          stopSourceDiscoverySessions(streamInfo);
          streamInfo.ActiveFallbackBackup = { playerType: readySource.playerType, signedOut: readySource.signedOut, brk, fallbackBackup: activeFallback.fallbackBackup || activeFallback };
        } else {
          const rejectionReason = sourceRejectionReason || sourceConfirmation?.reason || "second playlist snapshot unavailable";
          const rejectedForAds = !!sourceHasAds || rejectionReason.includes("ad markers") || rejectionReason.includes("ad tags");
          debugLog("Source candidate (" + readySource.playerType + ", " + loginLabel(readySource.signedOut) + ") rejected before upgrade: " + rejectionReason);
          const history = streamInfo.SourceCandidateHistory[sourceKey];
          if (rejectedForAds) history.adLadenCount++;
          else history.failedCount++;
          history.cleanStreak = 0;
          const status = streamInfo.SourceDiscoveryStatuses[sourceKey];
          if (status) {
            status.clean = false;
            status.candidateClean = false;
            status.checkedAt = Date.now();
            status.hasAds = rejectedForAds;
            status.failed = !rejectedForAds;
          }
        }
      }

      // Refresh the active playlist on every poll while Source candidates are checked.
      if (!backup) {
        const fallbackKey = backupCacheKey(activeFallback.playerType, activeFallback.signedOut);
        const fallbackEncodings = streamInfo.BackupEncodingsM3U8Cache[fallbackKey];
        let fallbackCandidate = fallbackEncodings
          ? await fetchBackupPlaylist(fallbackEncodings, activeFallback.playerType, currentResolution, realFetch)
          : null;
        if (streamInfo.Break !== brk || streamInfo.ActiveFallbackBackup !== activeFallback) {
          return stripAdSegments(textStr, false, streamInfo, brk);
        }
        let fallbackRejectionReason = brk.UnusableBackupPlayerTypes.has(activeFallback.playerType)
          ? "player type already marked unusable"
          : getBackupPlaylistRejectionReason(fallbackCandidate, currentResolution);

        // A single bad PIP manifest refresh is not enough to abandon a player that was
        // already committed. Confirm the rejection with one independent refresh first.
        if (activeFallback.playerType === "picture-by-picture" &&
            !brk.UnusableBackupPlayerTypes.has(activeFallback.playerType) &&
            fallbackRejectionReason && fallbackRejectionReason !== "codec mismatch" &&
            fallbackEncodings) {
          const firstFallbackRejectionReason = fallbackRejectionReason;
          await new Promise((resolve) => setTimeout(resolve, BACKUP_STABILITY_CONFIRM_DELAY_MS));
          const retryCandidate = await fetchBackupPlaylist(fallbackEncodings, activeFallback.playerType, currentResolution, realFetch);
          if (streamInfo.Break !== brk || streamInfo.ActiveFallbackBackup !== activeFallback) {
            return stripAdSegments(textStr, false, streamInfo, brk);
          }
          const retryRejectionReason = getBackupPlaylistRejectionReason(retryCandidate, currentResolution);
          if (!retryRejectionReason) {
            fallbackCandidate = retryCandidate;
            fallbackRejectionReason = null;
            debugLog("PIP playlist refresh was initially rejected (" + firstFallbackRejectionReason + ") but the independent retry was valid — keeping PIP active");
          } else {
            fallbackRejectionReason = "first refresh: " + firstFallbackRejectionReason + "; independent retry: " + retryRejectionReason;
          }
        }
        const fallbackValid = !brk.UnusableBackupPlayerTypes.has(activeFallback.playerType) &&
          !fallbackRejectionReason;
        if (!fallbackValid && activeFallback.playerType !== "picture-by-picture") {
          debugLog(() => "Active backup playlist rejected (" + activeFallback.playerType + "): " + fallbackRejectionReason);
        }
        if (fallbackValid) {
          if (hasAdTags(fallbackCandidate.m3u8)) blankHeldAdSegments(fallbackCandidate.m3u8);
          backup = { ...fallbackCandidate, signedOut: activeFallback.signedOut, searchStartedAt: Date.now(), coldTokenFetches: 0 };
        }

        // If an upgraded Source session becomes unhealthy, fall back to the retained
        // 360p session and resume Source discovery instead of leaving the player stranded.
        if (!backup && activeIsSource && activeFallback.fallbackBackup &&
            !brk.UnusableBackupPlayerTypes.has(activeFallback.fallbackBackup.playerType)) {
          const safeFallback = activeFallback.fallbackBackup;
          const safeKey = backupCacheKey(safeFallback.playerType, safeFallback.signedOut);
          const safeEncodings = streamInfo.BackupEncodingsM3U8Cache[safeKey];
          const safeCandidate = safeEncodings ? await fetchBackupPlaylist(safeEncodings, safeFallback.playerType, currentResolution, realFetch) : null;
          if (streamInfo.Break !== brk || streamInfo.ActiveFallbackBackup !== activeFallback) {
            return stripAdSegments(textStr, false, streamInfo, brk);
          }
          const safeRejectionReason = getBackupPlaylistRejectionReason(safeCandidate, currentResolution);
          if (!safeRejectionReason) {
            if (hasAdTags(safeCandidate.m3u8)) blankHeldAdSegments(safeCandidate.m3u8);
            backup = { ...safeCandidate, signedOut: safeFallback.signedOut, searchStartedAt: Date.now(), coldTokenFetches: 0 };
            streamInfo.ActiveFallbackBackup = safeFallback;
            startSourceDiscovery(streamInfo, brk, currentResolution, realFetch);
            debugLog("Source candidate lost its clean live playlist — returning to the retained 360p safety session");
          } else {
            debugLog("Retained 360p fallback playlist rejected (" + safeFallback.playerType + "): " + safeRejectionReason);
          }
        }
      }

      if (backup) {
        backup.m3u8 = alignPlaylistMediaSequence(backup.m3u8, textStr, backup.playerType, brk);
        textStr = backup.m3u8;
        commitBackup(streamInfo, brk, backup, backup.searchStartedAt, backup.coldTokenFetches);
        textStr = stripAdSegments(textStr, isCodecMismatch(currentResolution.Codecs, backup.codecs), streamInfo, brk);
        streamInfo.LastServedPlaylist = textStr;
        stepEarlyReload(brk, "", !codecSwapStarted);
        postBanner(streamInfo);
        return textStr;
      }
      // Do not replay a previous playlist when a fresh live snapshot is unavailable.
      if (activeIsSource) {
        // The active Source and its usable fallback are both unavailable.
        // Clear the active marker and let the normal backup search find a replacement.
        streamInfo.ActiveFallbackBackup = null;
        stopSourceDiscoverySessions(streamInfo);
        debugLog("Active Source and retained fallback playlists are unavailable — searching for a replacement backup");
      } else if (!activeFallbackAbandoned && activeFallback.playerType === "picture-by-picture") {
        // A PIP playlist that no longer supplies a valid live snapshot is not a fallback.
        // Stop retrying it for this break and continue into the Source search below.
        brk.UnusableBackupPlayerTypes.add(activeFallback.playerType);
        brk.PipFailoverStartedAt ||= Date.now();
        streamInfo.ActiveFallbackBackup = null;
        activeFallbackAbandoned = true;
        postToPage({ key: "StopPipBackupPlaybackWatch", value: { breakStartedAt: brk.StartedAt } });
        debugLog("PIP backup playlist rejected after an independent retry (" + fallbackRejectionReason + ") — skipping it for the rest of this ad break and searching Source candidates");
      } else if (!activeFallbackAbandoned) {
        textStr = stripAdSegments(textStr, false, streamInfo, brk);
        // The player is receiving the native playlist again; track this served timeline
        // instead of retaining an obsolete backup manifest as the next handoff reference.
        streamInfo.LastServedPlaylist = textStr;
        stepEarlyReload(brk, "", !codecSwapStarted);
        postBanner(streamInfo);
        return textStr;
      }
    }

    const backupSearch = await beginBackupSearch(streamInfo, BACKUP_SEARCH_MAX_WAIT_MS);
    if (backupSearch) {
      try {
        backup = await searchBackup(streamInfo, brk, currentResolution, realFetch);
      } finally {
        endBackupSearch(streamInfo, backupSearch);
      }
    } else {
      debugLog(() => "Backup search still running after " + BACKUP_SEARCH_MAX_WAIT_MS + "ms — skipping this duplicate poll instead of starting a competing search");
    }
    if (streamInfo.Break !== brk) {
      if (backup) {
        debugLog("Discarded stale backup commit (" + backup.playerType + ", " + (Date.now() - backup.searchStartedAt) + "ms) — break ended during search");
      }
      textStr = stripAdSegments(textStr, false, streamInfo, brk);
      postBanner(streamInfo);
      return textStr;
    }
    if (backup) {
      backup.m3u8 = alignPlaylistMediaSequence(backup.m3u8, textStr, backup.playerType, brk);
      textStr = backup.m3u8;
      commitBackup(streamInfo, brk, backup, backup.searchStartedAt, backup.coldTokenFetches);
      if (isLowQualityPlayerType(backup.playerType)) {
        streamInfo.ActiveFallbackBackup = {
          playerType: backup.playerType, signedOut: backup.signedOut === true, brk
        };
        startSourceDiscovery(streamInfo, brk, currentResolution, realFetch);
      }
    }
    const stripAll = backup ? isCodecMismatch(currentResolution.Codecs, backup.codecs) : isEnhanced && !!streamInfo.ModifiedM3U8;
    textStr = stripAdSegments(textStr, stripAll, streamInfo, brk);
    // Always retain the playlist actually handed to the player. The next clean native
    // poll can then align against the last served timeline, whether it was a backup or
    // a filtered native fallback.
    streamInfo.LastServedPlaylist = textStr;
    stepEarlyReload(brk, "", !codecSwapStarted);
    postBanner(streamInfo);
    return textStr;
  }
  function maybeStartCodecSwap(streamInfo, brk) {
    if (!streamInfo.ModifiedM3U8 || streamInfo.CodecSwap !== "native" || brk.CodecSwapTried || streamInfo.LastPlayerReload && Date.now() - streamInfo.LastPlayerReload < POST_AD_REENTRY_GUARD_MS) {
      return false;
    }
    brk.CodecSwapTried = true;
    streamInfo.CodecSwap = "switching";
    streamInfo.LastPlayerReload = Date.now();
    requestReload("codec-swap", (outcome) => {
      if (streamInfo.CodecSwap !== "switching") return;
      if (outcome === "reloaded") {
        streamInfo.CodecSwap = "swapped";
      } else {
        streamInfo.CodecSwap = "native";
        debugLog(
          "Codec-swap reload not done by the page (" + outcome + ") — staying on native codec"
        );
      }
    });
    return true;
  }
  var PS4_MAX_CONSECUTIVE_FAILURES = 3;
  function notePs4Outcome(playerType, gotPlaylist) {
    if (playerType !== "site-ps4") return;
    if (gotPlaylist) {
      state.Ps4Failures = 0;
      return;
    }
    state.Ps4Failures = (state.Ps4Failures || 0) + 1;
    if (state.Ps4Failures >= PS4_MAX_CONSECUTIVE_FAILURES && state.Ps4Backup) {
      state.Ps4Backup = false;
      debugLog("site-ps4 backup produced no playlist " + state.Ps4Failures + " times in a row — disabling it for this player session");
    }
  }
  function noteOptionalBackupSignedOutRefusal(brk, playerType, refusal) {
    if (String(playerType).toLowerCase().endsWith("-ps4")) {
      debugLog("Signed-out token/Usher refused for optional " + playerType + " (" + refusal + ") — not counted against signed-out backups");
      return;
    }
    noteSignedOutRefusal(brk, playerType, refusal);
  }
  function backupOrder(streamInfo, brk, signedOut, isDoingMinimalRequests = false) {
    const lowQuality = state.PictureByPictureBackup ? ["picture-by-picture"] : [];
    const types = state.PreferLowQualityBackup ? [...state.BackupPlayerTypes, ...lowQuality] : [...state.BackupPlayerTypes];
    if (state.AndroidBackups && !isDoingMinimalRequests) {
      // Keep the Android web client as a Source-tier candidate, not another 360p fallback.
      types.push("site-android");
      if (!brk.LoggedAndroidBackupsThisBreak) {
        brk.LoggedAndroidBackupsThisBreak = true;
        debugLog("Android Source backup enabled — probing site-android after the standard Source candidates");
      }
    }
    if (state.Ps4Backup) {
      if (!brk.IsMidroll) {
        types.unshift("site-ps4");
      } else {
        const embedIndex = types.indexOf("embed");
        types.splice(embedIndex >= 0 ? embedIndex + 1 : state.BackupPlayerTypes.length, 0, "site-ps4");
      }
    }
    const moveToFront = (t) => {
      const index = types.indexOf(t);
      if (index > 0) {
        types.splice(index, 1);
        types.unshift(t);
        return true;
      }
      return false;
    };
    if (streamInfo.PinnedBackupPlayerType) {
      moveToFront(streamInfo.PinnedBackupPlayerType);
    }
    const cleanReadyType = types.find((t) => {
      const status = streamInfo.SourceDiscoveryStatuses && streamInfo.SourceDiscoveryStatuses[backupCacheKey(t, signedOut)];
      return status && status.clean === true && Date.now() - status.checkedAt <= 2 * SOURCE_DISCOVERY_POLL_INTERVAL_MS;
    });
    if (cleanReadyType) {
      moveToFront(cleanReadyType);
      if (!brk.LoggedSourceDiscoveryPriority) {
        brk.LoggedSourceDiscoveryPriority = true;
        debugLog("Prioritizing recently clean Source candidate (" + cleanReadyType + ", " + loginLabel(signedOut) + ")");
      }
    }
    if (brk.ContaminatedTypes.size > 0) {
      const clean = types.filter((t) => !brk.ContaminatedTypes.has(backupContaminationKey(t, signedOut)));
      const contam = types.filter((t) => brk.ContaminatedTypes.has(backupContaminationKey(t, signedOut)));
      if (contam.length > 0 && clean.length > 0) {
        types.length = 0;
        types.push(...clean, ...contam);
        if (!brk.LoggedContamReorder) {
          brk.LoggedContamReorder = true;
          debugLog(
            "Contamination-aware reorder — trying [" + clean.join(", ") + "] before known-contaminated [" + contam.join(", ") + "]"
          );
        }
      }
    }
    // This is a preroll-specific candidate; keep it first after all other priority
    // reordering so a previously pinned web type cannot silently demote it.
    if (state.Ps4Backup && !brk.IsMidroll) moveToFront("site-ps4");
    return types;
  }

  function countUsableLiveSegments(m3u8) {
    if (state.AllSegmentsAreAdSegments) return 0;
    const lines = m3u8.split(/\r?\n/);
    const liveMarkerOver = state.LiveMarkerBreakEnd && state.SimulatedAdsDepth === 0 && getLiveMarkerAdOver(m3u8, state.BackupLiveMarkerMinLive).over;
    let inCueOut = false;
    let count = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (line.includes("EXT-X-CUE-OUT")) {
        inCueOut = true;
      } else if (line.includes("EXT-X-CUE-IN")) {
        inCueOut = false;
      }
      if (i < lines.length - 1 && line.startsWith("#EXTINF")) {
        const segmentUrl = lines[i + 1];
        if (liveMarkerOver && line.includes(",live")) inCueOut = false;
        if (line.includes(",live") && !inCueOut && !matchesAdUrlPattern(segmentUrl) && !state.AdSegmentCache.has(segmentUrl)) {
          count++;
        }
      }
    }
    return count;
  }

  function orderPlayerTypesByQuality(playerTypes) {
    // Picture-in-Picture is the only 360p fallback; try Source candidates immediately after it.
    const low = playerTypes.filter((type) => isLowQualityPlayerType(type));
    const source = playerTypes.filter((type) => !isLowQualityPlayerType(type));
    return [...low, ...source];
  }
  function getSourceDiscoveryPoolScore(streamInfo, signedOut, now = Date.now()) {
    const statuses = streamInfo.SourceDiscoveryStatuses || Object.create(null);
    let cleanCount = 0;
    let reliability = 0;
    let newestCleanAt = 0;
    for (const playerType of SOURCE_DISCOVERY_PLAYER_TYPES) {
      const key = backupCacheKey(playerType, signedOut);
      const status = statuses[key];
      const history = streamInfo.SourceCandidateHistory[key] || {};
      if (status && status.clean === true && now - status.checkedAt <= SOURCE_DISCOVERY_POLL_INTERVAL_MS * 2) {
        cleanCount++;
        reliability += (history.cleanCount || 0) - 2 * (history.adLadenCount || 0) - (history.failedCount || 0);
        newestCleanAt = Math.max(newestCleanAt, status.checkedAt || 0);
      }
    }
    return { cleanCount, reliability, newestCleanAt };
  }
  function chooseBackupLoginModes(streamInfo, preferredSignedOut, maySwitchLogin) {
    const modes = [preferredSignedOut];
    if (maySwitchLogin) modes.push(!preferredSignedOut);
    if (modes.length === 2) {
      const preferredScore = getSourceDiscoveryPoolScore(streamInfo, modes[0]);
      const alternateScore = getSourceDiscoveryPoolScore(streamInfo, modes[1]);
      if (alternateScore.cleanCount > preferredScore.cleanCount ||
          (alternateScore.cleanCount === preferredScore.cleanCount && alternateScore.reliability > preferredScore.reliability) ||
          (alternateScore.cleanCount === preferredScore.cleanCount && alternateScore.reliability === preferredScore.reliability && alternateScore.cleanCount > 0 && alternateScore.newestCleanAt > preferredScore.newestCleanAt)) {
        modes.reverse();
      }
    }
    return modes;
  }
  function getPlaylistMediaSequence(m3u8) {
    const match = String(m3u8 || "").match(/^#EXT-X-MEDIA-SEQUENCE:(\d+)\s*$/m);
    return match ? Number(match[1]) : null;
  }

  function getPlaylistProgramDateTimeline(m3u8) {
    const mediaSequence = getPlaylistMediaSequence(m3u8);
    if (mediaSequence === null) return [];
    const segments = [];
    const lines = String(m3u8 || "").split(/\r?\n/);
    let currentProgramTime = null;
    let pendingDuration = null;
    let segmentIndex = 0;
    for (const line of lines) {
      if (line.startsWith("#EXT-X-PROGRAM-DATE-TIME:")) {
        const timestamp = Date.parse(line.slice("#EXT-X-PROGRAM-DATE-TIME:".length).trim());
        currentProgramTime = Number.isFinite(timestamp) ? timestamp : null;
      } else if (line.startsWith("#EXTINF:")) {
        const duration = Number.parseFloat(line.slice("#EXTINF:".length).split(",")[0]);
        pendingDuration = Number.isFinite(duration) && duration > 0 ? duration : null;
      } else if (pendingDuration !== null && line.trim() && !line.startsWith("#")) {
        if (currentProgramTime !== null) {
          segments.push({
            sequence: mediaSequence + segmentIndex,
            timestamp: currentProgramTime,
            index: segmentIndex
          });
          currentProgramTime += pendingDuration * 1e3;
        }
        segmentIndex++;
        pendingDuration = null;
      }
    }
    return segments;
  }

  function alignPlaylistMediaSequence(targetText, referenceText, playerType, brk) {
    const targetSequence = getPlaylistMediaSequence(targetText);
    const referenceSequence = getPlaylistMediaSequence(referenceText);
    if (targetSequence === null || referenceSequence === null) return targetText;

    const targetTimeline = getPlaylistProgramDateTimeline(targetText);
    const referenceTimeline = getPlaylistProgramDateTimeline(referenceText);
    let best = null;
    for (const referenceSegment of referenceTimeline) {
      for (const targetSegment of targetTimeline) {
        const delta = Math.abs(referenceSegment.timestamp - targetSegment.timestamp);
        if (delta <= 500 && (!best || delta < best.delta ||
            delta === best.delta && referenceSegment.timestamp > best.timestamp)) {
          best = { referenceSegment, targetSegment, delta, timestamp: referenceSegment.timestamp };
        }
      }
    }

    const diagnosticKey = playerType + "|" +
      (!referenceTimeline.length || !targetTimeline.length ? "missing-program-date-time" : best ? "aligned" : "no-overlap");
    if (!best) {
      if (brk && brk.LastSequenceAlignmentDiagnostic !== diagnosticKey) {
        brk.LastSequenceAlignmentDiagnostic = diagnosticKey;
        debugLog("Media sequence alignment skipped for " + playerType +
          (diagnosticKey.endsWith("missing-program-date-time")
            ? " — one or both playlists lack PROGRAM-DATE-TIME"
            : " — no matching program-time segment was found"));
      }
      return targetText;
    }

    // Keep the target segment's sequence number equal to the matching reference segment.
    const alignedSequence = best.referenceSegment.sequence - best.targetSegment.index;
    if (!Number.isSafeInteger(alignedSequence) || alignedSequence < 0) {
      if (brk && brk.LastSequenceAlignmentDiagnostic !== playerType + "|invalid-offset") {
        brk.LastSequenceAlignmentDiagnostic = playerType + "|invalid-offset";
        debugLog("Media sequence alignment skipped for " + playerType + " — calculated offset was invalid");
      }
      return targetText;
    }
    if (alignedSequence === targetSequence) return targetText;
    if (brk && brk.LastSequenceAlignmentDiagnostic !== diagnosticKey) {
      brk.LastSequenceAlignmentDiagnostic = diagnosticKey;
      debugLog("Aligned " + playerType + " media sequence " + targetSequence + " → " +
        alignedSequence + " using matching PROGRAM-DATE-TIME (Δ" + best.delta + "ms)");
    }
    return targetText.replace(
      /^#EXT-X-MEDIA-SEQUENCE:\d+\s*$/m,
      "#EXT-X-MEDIA-SEQUENCE:" + alignedSequence
    );
  }
  var BACKUP_SEARCH_MAX_WAIT_MS = 3e3;
  var BACKUP_SEARCH_STALE_MS = 3e4;
  var BACKUP_SESSION_MAX_AD_AGE_MS = 6e4;
  var FRESH_PROBE_INTERVAL_MS = 15e3;
  var WHOLE_BREAK_SESSION_TYPES = ["picture-by-picture"];
  function shouldKeepAdLadenSession(streamInfo, brk, playerType, cacheKey, now) {
    if (!state.KeepBackupSessions) return false;
    const adSince = streamInfo.BackupSessionAdSince[cacheKey] || now;
    if (now - adSince < BACKUP_SESSION_MAX_AD_AGE_MS) return true;
    if (!state.StaggeredBackupSessions) return false;
    // A session that was already carrying ads before this break is stale, even for
    // the normally whole-break 360p sessions.
    if (adSince < brk.StartedAt) return false;
    if (brk.IsMidroll && WHOLE_BREAK_SESSION_TYPES.includes(playerType)) return true;
    // Once a session is old enough, replace no more than one every 15 seconds.
    return now - (streamInfo.LastFreshProbeAt || 0) < FRESH_PROBE_INTERVAL_MS;
  }
  // Full-quality backups are opened once the main stream is stable, then kept alive by
  // fetching only their media playlists. No video segments are downloaded or decoded.
  var SOURCE_DISCOVERY_PLAYER_TYPES = ["site", "popout", "mobile_web", "embed"];
  // Start the signed-in pool 1.5 seconds after the signed-out pool begins, so its
  // initial token requests don't land on top of page/player initialization.
  var SOURCE_DISCOVERY_POOL_STAGGER_MS = 1500;
  var BACKUP_STABILITY_CONFIRM_DELAY_MS = 1000;
  var SOURCE_DISCOVERY_POLL_INTERVAL_MS = 10e3;
  // Keep one proven-clean candidate hot; rotate the other candidates less often.
  var SOURCE_DISCOVERY_IDLE_TIMEOUT_MS = 6e4;
  var SOURCE_DISCOVERY_TOKEN_MAX_AGE_MS = 15 * 60 * 1e3;

  function stopSourceDiscoverySessions(streamInfo) {
    if (streamInfo.SourceDiscoveryStartTimer) {
      clearTimeout(streamInfo.SourceDiscoveryStartTimer);
      streamInfo.SourceDiscoveryStartTimer = null;
    }
    if (streamInfo.SourceDiscoveryTimer) {
      clearInterval(streamInfo.SourceDiscoveryTimer);
      streamInfo.SourceDiscoveryTimer = null;
    }
    streamInfo.SourceDiscoveryBreak = null;
    streamInfo.SourceDiscoveryBusy = false;
  }

  function startSourceDiscovery(streamInfo, brk, currentResolution, realFetch) {
    if (!streamInfo || !brk || streamInfo.Break !== brk || !currentResolution || !realFetch) return;
    streamInfo.SourceDiscoveryBreak = brk;
    streamInfo.SourceDiscoveryTarget = currentResolution;
    streamInfo.SourceDiscoveryFetch = realFetch;
    if (streamInfo.SourceDiscoveryTimer || streamInfo.SourceDiscoveryStartTimer) return;
    for (const status of Object.values(streamInfo.SourceDiscoveryStatuses || {})) {
      if (status) { status.clean = false; status.candidateClean = false; }
    }
    debugLog("Starting Source discovery while the clean 360p fallback remains active");
    streamInfo.SourceDiscoveryStartTimer = setTimeout(() => {
      streamInfo.SourceDiscoveryStartTimer = null;
      if (streamInfo.Break !== brk || streamInfo.SourceDiscoveryBreak !== brk) return;
      pollSourceDiscoverySessions(streamInfo).catch((err) => debugLog("Source discovery poll failed: " + (err && err.message || err)));
      streamInfo.SourceDiscoveryTimer = setInterval(() => {
        if (streamInfo.Break !== brk || streamInfo.SourceDiscoveryBreak !== brk) {
          stopSourceDiscoverySessions(streamInfo);
          return;
        }
        pollSourceDiscoverySessions(streamInfo).catch((err) => debugLog("Source discovery poll failed: " + (err && err.message || err)));
      }, SOURCE_DISCOVERY_POLL_INTERVAL_MS);
    }, 0);
  }

  function createSourceDiscoveryContext(streamInfo, signedOut) {
    if (!streamInfo.SourceDiscoveryContexts) streamInfo.SourceDiscoveryContexts = Object.create(null);
    const key = signedOut ? "signed-out" : "signed-in";
    if (!streamInfo.SourceDiscoveryContexts[key]) {
      streamInfo.SourceDiscoveryContexts[key] = {
        StartedAt: Date.now(),
        IsMidroll: false,
        SignedOutRefusals: 0,
        SignedOutDeviceId: randomDeviceId(),
        FailedBackupPlayerTypes: new Map(),
        LoggedSignedOutTokens: false,
        LoggedSignedInTokens: false
      };
    }
    const context = streamInfo.SourceDiscoveryContexts[key];
    const activeBreak = streamInfo.Break;
    if (context.BreakRef !== activeBreak) {
      context.BreakRef = activeBreak;
      context.SignedOutRefusals = 0;
    }
    return context;
  }

  async function pollSourceDiscoveryPool(streamInfo, signedOut, currentResolution, realFetch) {
    if (state.PageHidden) return;
    const discoveryContext = createSourceDiscoveryContext(streamInfo, signedOut);
    streamInfo.SourceDiscoveryStatuses ||= Object.create(null);
    streamInfo.SourceDiscoveryRetryAt ||= Object.create(null);

    // Probe every Source candidate. The best clean result is selected after all checks finish.
    const checks = SOURCE_DISCOVERY_PLAYER_TYPES.map(async (playerType) => {
      if (state.PageHidden) return;
      const cacheKey = backupCacheKey(playerType, signedOut);
      const now = Date.now();
      // The best-known clean candidate remains hot at the normal 10s cadence.
      if ((streamInfo.SourceDiscoveryRetryAt[cacheKey] || 0) > now) return;

      try {
        let encodingsM3u8 = streamInfo.BackupEncodingsM3U8Cache[cacheKey];
        const sessionStartedAt = streamInfo.BackupSessionStartedAt[cacheKey] || 0;

        if (encodingsM3u8 && sessionStartedAt && now - sessionStartedAt > SOURCE_DISCOVERY_TOKEN_MAX_AGE_MS) {
          streamInfo.BackupEncodingsM3U8Cache[cacheKey] = null;
          encodingsM3u8 = null;
          streamInfo.BackupSessionReplacedAt[cacheKey] = now;
        }

        if (!encodingsM3u8) {
          const fetched = await fetchBackupEncodings(streamInfo, discoveryContext, playerType, realFetch, signedOut, cacheKey);
          if (state.PageHidden || streamInfo.Break !== streamInfo.SourceDiscoveryBreak) return;
          if (typeof fetched !== "string" || fetched === "missing-token") {
            const failedAt = Date.now();
            streamInfo.SourceDiscoveryRetryAt[cacheKey] = failedAt + 15e3;
            streamInfo.SourceCandidateHistory ||= Object.create(null);
            const history = streamInfo.SourceCandidateHistory[cacheKey] ||= { cleanCount: 0, adLadenCount: 0, failedCount: 0, cleanStreak: 0, lastCleanAt: 0 };
            history.failedCount++;
            history.cleanStreak = 0;
            streamInfo.SourceDiscoveryStatuses[cacheKey] = {
              clean: false, candidateClean: false, cleanStreak: 0,
              hasAds: false, failed: true, checkedAt: failedAt, liveSegments: 0
            };
            return;
          }
          encodingsM3u8 = fetched;
        }

        const candidate = await fetchBackupPlaylist(encodingsM3u8, playerType, currentResolution, realFetch);
        if (state.PageHidden || streamInfo.Break !== streamInfo.SourceDiscoveryBreak) return;
        if (!candidate) {
          const failedAt = Date.now();
          streamInfo.SourceDiscoveryRetryAt[cacheKey] = failedAt + 5e3;
          streamInfo.SourceCandidateHistory ||= Object.create(null);
          const history = streamInfo.SourceCandidateHistory[cacheKey] ||= { cleanCount: 0, adLadenCount: 0, failedCount: 0, cleanStreak: 0, lastCleanAt: 0 };
          history.failedCount++;
          history.cleanStreak = 0;
          streamInfo.SourceDiscoveryStatuses[cacheKey] = {
            clean: false, candidateClean: false, cleanStreak: 0,
            hasAds: false, failed: true, checkedAt: failedAt, liveSegments: 0
          };
          return;
        }

        const checkedAt = Date.now();
        const hasAds = backupPlaylistHasAds(candidate.m3u8);
        if (!hasAds && hasAdTags(candidate.m3u8)) blankHeldAdSegments(candidate.m3u8);

        const liveSegments = isCodecMismatch(currentResolution.Codecs, candidate.codecs)
          ? 0 : countUsableLiveSegments(candidate.m3u8);
        const candidateClean = !hasAds &&
          (!hasAdTags(candidate.m3u8) || getLiveMarkerAdOver(candidate.m3u8, state.BackupLiveMarkerMinLive).over) &&
          liveSegments > 0;
        streamInfo.SourceCandidateHistory ||= Object.create(null);
        const history = streamInfo.SourceCandidateHistory[cacheKey] ||= {
          cleanCount: 0, adLadenCount: 0, failedCount: 0, cleanStreak: 0, lastCleanAt: 0
        };
        if (candidateClean) { history.cleanCount++; history.lastCleanAt = checkedAt; }
        else if (hasAds) history.adLadenCount++;
        else history.failedCount++;
        const previous = streamInfo.SourceDiscoveryStatuses[cacheKey];
        const previousIsRecent = previous && checkedAt - previous.checkedAt <= SOURCE_DISCOVERY_POLL_INTERVAL_MS * 2;
        const cleanStreak = candidateClean ? (previousIsRecent && previous.candidateClean ? (previous.cleanStreak || 1) + 1 : 1) : 0;
        // A Source candidate is only marked selectable after two consecutive clean playlist
        // observations. This prevents one transient post-ad snapshot from winning a switch.
        const clean = candidateClean && cleanStreak >= 2;
        history.cleanStreak = cleanStreak;

        if (hasAds) {
          if (!streamInfo.BackupSessionAdSince[cacheKey]) streamInfo.BackupSessionAdSince[cacheKey] = checkedAt;
        } else {
          delete streamInfo.BackupSessionAdSince[cacheKey];
        }

        streamInfo.SourceDiscoveryRetryAt[cacheKey] = 0;
        streamInfo.SourceDiscoveryStatuses[cacheKey] = {
          clean, candidateClean, cleanStreak, hasAds, liveSegments, checkedAt, failed: false
        };

        if (!previous || previous.clean !== clean || previous.hasAds !== hasAds || previous.cleanStreak !== cleanStreak) {
          const quality = String(currentResolution.Resolution || "").split("x")[1] || "?";
          const fps = currentResolution.FrameRate ? "@" + currentResolution.FrameRate + "fps" : "";
          debugLog(() =>
            "Source discovery session (" + playerType + ", " + loginLabel(signedOut) + ") " +
            (clean ? "clean and stable" : candidateClean ? "clean candidate; awaiting second confirmation" : hasAds ? "still has its own ad" : "has no usable live segments") +
            " — " + liveSegments + " live segments, target " + quality + "p" + fps
          );
        }
      } catch (error) {
        const failedAt = Date.now();
        streamInfo.SourceDiscoveryRetryAt[cacheKey] = failedAt + 15e3;
        streamInfo.SourceCandidateHistory ||= Object.create(null);
        const history = streamInfo.SourceCandidateHistory[cacheKey] ||= { cleanCount: 0, adLadenCount: 0, failedCount: 0, cleanStreak: 0, lastCleanAt: 0 };
        history.failedCount++;
        history.cleanStreak = 0;
        streamInfo.SourceDiscoveryStatuses[cacheKey] = {
          clean: false, candidateClean: false, cleanStreak: 0,
          hasAds: false, failed: true, checkedAt: failedAt, liveSegments: 0
        };
        debugLog(
          "Source discovery check failed (" + playerType + ", " + loginLabel(signedOut) + ") — " +
          (error && error.message || String(error)) + "; retrying after 15s"
        );
      }
    });

    await Promise.allSettled(checks);
    const cleanCount = SOURCE_DISCOVERY_PLAYER_TYPES.filter((playerType) => {
      const status = streamInfo.SourceDiscoveryStatuses[backupCacheKey(playerType, signedOut)];
      return status && status.clean && Date.now() - status.checkedAt <= SOURCE_DISCOVERY_POLL_INTERVAL_MS * 2;
    }).length;
    const poolKey = signedOut ? "signed-out" : "signed-in";
    streamInfo.SourceDiscoveryCleanCount ||= Object.create(null);
    if (streamInfo.SourceDiscoveryCleanCount[poolKey] !== cleanCount) {
      streamInfo.SourceDiscoveryCleanCount[poolKey] = cleanCount;
      debugLog("Source discovery pool (" + poolKey + "): " + cleanCount + "/" + SOURCE_DISCOVERY_PLAYER_TYPES.length + " full-quality sessions currently clean");
    }
  }

  function getBestSourceDiscoveryCandidate(streamInfo) {
    const statuses = streamInfo.SourceDiscoveryStatuses || Object.create(null);
    const histories = streamInfo.SourceCandidateHistory || Object.create(null);
    const now = Date.now();
    return Object.keys(statuses).filter((key) => {
      const status = statuses[key];
      const type = key.slice(key.indexOf("|") + 1);
      return !isLowQualityPlayerType(type) && status && status.clean === true &&
        now - status.checkedAt <= SOURCE_DISCOVERY_POLL_INTERVAL_MS * 2;
    }).map((key) => ({
      playerType: key.slice(key.indexOf("|") + 1),
      signedOut: key.startsWith("signed-out|"),
      history: histories[key] || {},
      checkedAt: statuses[key].checkedAt
    })).sort((a,b) =>
      ((b.history.cleanCount || 0) - 2 * (b.history.adLadenCount || 0) - (b.history.failedCount || 0)) -
      ((a.history.cleanCount || 0) - 2 * (a.history.adLadenCount || 0) - (a.history.failedCount || 0)) ||
      (b.history.cleanCount || 0) - (a.history.cleanCount || 0) ||
      (b.history.cleanStreak || 0) - (a.history.cleanStreak || 0) ||
      b.checkedAt - a.checkedAt
    )[0] || null;
  }

  async function pollSourceDiscoverySessions(streamInfo) {
    if (state.PageHidden || !streamInfo || !streamInfo.Break || streamInfo.SourceDiscoveryBreak !== streamInfo.Break || streamInfo.SourceDiscoveryBusy) return;
    if (Date.now() - streamInfo.LastSeenAt > SOURCE_DISCOVERY_IDLE_TIMEOUT_MS) {
      stopSourceDiscoverySessions(streamInfo);
      return;
    }

    const currentResolution = streamInfo.SourceDiscoveryTarget;
    const realFetch = streamInfo.SourceDiscoveryFetch;
    if (!currentResolution || !realFetch) return;
    const lock = await beginBackupSearch(streamInfo, 0);
    if (!lock) return;

    streamInfo.SourceDiscoveryBusy = true;
    try {
      if (!streamInfo.Break || streamInfo.SourceDiscoveryBreak !== streamInfo.Break) return;
      const pools = [];
      if (state.SignedOutBackupTokens) pools.push(true);
      if (state.WarmSignedInBackupPool &&
          (!state.SignedOutBackupTokens || state.SwitchBackupLogin)) {
        pools.push(false);
      }

      for (let i = 0; i < pools.length; i++) {
        if (state.PageHidden || !streamInfo.Break || streamInfo.SourceDiscoveryBreak !== streamInfo.Break) break;
        if (i > 0) await new Promise((resolve) => setTimeout(resolve, SOURCE_DISCOVERY_POOL_STAGGER_MS));
        await pollSourceDiscoveryPool(streamInfo, pools[i], currentResolution, realFetch);
      }
    } finally {
      streamInfo.SourceDiscoveryBusy = false;
      endBackupSearch(streamInfo, lock);
    }
  }

  async function beginBackupSearch(streamInfo, maxWaitMs) {
    const arrivedAt = Date.now();
    let running;
    while ((running = streamInfo.BackupSearch)) {
      if (Date.now() - running.startedAt >= BACKUP_SEARCH_STALE_MS) {
        // Elapsed time alone does not mean the original async search has stopped.
        // Taking over here lets the old search continue mutating the same token and
        // playlist caches while a second search starts. Keep ownership with the
        // original request; per-request network deadlines will make it settle.
        debugLog("Previous backup search exceeded 30s but is still running — retaining its lock and skipping this overlapping search");
        return null;
      }
      const left = Math.min(arrivedAt, running.startedAt) + maxWaitMs - Date.now();
      if (left <= 0) return null;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, left);
        running.waiters.push(() => { clearTimeout(timer); resolve(); });
      });
    }
    const search = { startedAt: Date.now(), waiters: [] };
    streamInfo.BackupSearch = search;
    return search;
  }
  function endBackupSearch(streamInfo, search) {
    if (!search) return;
    if (streamInfo.BackupSearch === search) streamInfo.BackupSearch = null;
    for (const resolve of search.waiters.splice(0)) resolve();
  }
  async function searchBackup(streamInfo, brk, currentResolution, realFetch) {
    const backupSearchStart = Date.now();
    let backupColdTokenFetches = 0;
    let found = null;
    let foundClean = false;
    let unusableCandidateSeen = false;
    const isDoingMinimalRequests = streamInfo.LastPlayerReload > Date.now() - state.PlayerReloadMinimalRequestsTime;
    let preferredSignedOut = state.SignedOutBackupTokens && !streamInfo.SignedInBackupMode && brk.SignedOutRefusals < SIGNED_OUT_MAX_REFUSALS;
    const maySwitchLogin = state.SwitchBackupLogin && state.SignedOutBackupTokens && brk.SignedOutRefusals < SIGNED_OUT_MAX_REFUSALS && !isDoingMinimalRequests;
    const modesToTry = chooseBackupLoginModes(streamInfo, preferredSignedOut, maySwitchLogin);
    preferredSignedOut = modesToTry[0];
    if (modesToTry.length > 1 && modesToTry[0] !== (state.SignedOutBackupTokens && !streamInfo.SignedInBackupMode && brk.SignedOutRefusals < SIGNED_OUT_MAX_REFUSALS)) {
      const preferredScore = getSourceDiscoveryPoolScore(streamInfo, modesToTry[0]);
      const otherScore = getSourceDiscoveryPoolScore(streamInfo, modesToTry[1]);
      debugLog("Prioritizing " + loginLabel(preferredSignedOut, "-") + " backup pool by Source history (" + preferredScore.cleanCount + " clean vs " + otherScore.cleanCount + ")");
    }
    const modeResults = [];
    const adLadenFallbacks = [];

    for (let modeIndex = 0; modeIndex < modesToTry.length && !foundClean; modeIndex++) {
      const signedOut = modesToTry[modeIndex];
      const playerTypesToTry = orderPlayerTypesByQuality(backupOrder(streamInfo, brk, signedOut, isDoingMinimalRequests));
      let modeAllAdLaden = playerTypesToTry.length > 0;
      let modeBestAdLaden = null;
      let modeBestAdLadenLiveSegments = 0;
      let modeActiveAdLaden = null;

      for (let playerTypeIndex = 0; playerTypeIndex < playerTypesToTry.length && !foundClean; playerTypeIndex++) {
        if (signedOut && brk.SignedOutRefusals >= SIGNED_OUT_MAX_REFUSALS) {
          modeAllAdLaden = false;
          break;
        }
        const playerType = playerTypesToTry[playerTypeIndex];
        const cacheKey = backupCacheKey(playerType, signedOut);
        if (brk.UnusableBackupPlayerTypes.has(playerType)) {
          modeAllAdLaden = false;
          continue;
        }
        const failedAt = brk.FailedBackupPlayerTypes.get(cacheKey);
        if (failedAt && Date.now() - failedAt < 5e3) {
          modeAllAdLaden = false;
          continue;
        }

        let candidateWasAdLaden = false;
        for (let i = 0; i < 2; i++) {
          let isFreshM3u8 = false;
          let encodingsM3u8 = streamInfo.BackupEncodingsM3U8Cache[cacheKey];
          if (!encodingsM3u8) {
            isFreshM3u8 = true;
            backupColdTokenFetches++;
            const fetched = await fetchBackupEncodings(streamInfo, brk, playerType, realFetch, signedOut, cacheKey);
            if (fetched === "missing-token") {
              notePs4Outcome(playerType, false);
              if (i === 1) recordTokenFetchFailure(streamInfo, brk, cacheKey);
              continue;
            }
            encodingsM3u8 = fetched;
          }
          let candidate = encodingsM3u8 ? await fetchBackupPlaylist(encodingsM3u8, playerType, currentResolution, realFetch) : null;
          notePs4Outcome(playerType, !!candidate);
          if (candidate) {
            // A real media playlist proves this signed-out session was accepted; token
            // or Usher refusals before it should not force the stream into signed-in mode.
            if (signedOut) brk.SignedOutRefusals = 0;
            let backupHasAds = backupPlaylistHasAds(candidate.m3u8);
            // Source-quality candidates must pass two independent clean snapshots before
            // they can replace the current stream. The extra confirmation also catches a
            // short clean-looking window immediately before Twitch's own ads appear.
            if (!backupHasAds && !isLowQualityPlayerType(playerType) &&
                !isCodecMismatch(currentResolution.Codecs, candidate.codecs) &&
                countUsableLiveSegments(candidate.m3u8) > 0) {
              const confirmation = await confirmStableBackupPlaylist(candidate, encodingsM3u8, playerType, currentResolution, realFetch);
              if (!confirmation.candidate) {
                modeAllAdLaden = false;
                unusableCandidateSeen = true;
                debugLog("Source candidate (" + playerType + ", " + loginLabel(signedOut) + ") failed its second-snapshot check: " + confirmation.reason + " — not switching");
                break;
              }
              candidate = confirmation.candidate;
              backupHasAds = backupPlaylistHasAds(candidate.m3u8);
            } else if (!backupHasAds && hasAdTags(candidate.m3u8) &&
                       getLiveMarkerAdOver(candidate.m3u8, state.BackupLiveMarkerMinLive).over) {
              const confirmed = await confirmStableLiveMarkerBackup(candidate, encodingsM3u8, playerType, currentResolution, realFetch);
              if (!confirmed) {
                modeAllAdLaden = false;
                unusableCandidateSeen = true;
                debugLog("Backup (" + playerType + ", " + loginLabel(signedOut) + ") had a live marker but did not pass the second-snapshot confirmation — not switching yet");
                break;
              }
              candidate = confirmed;
              backupHasAds = backupPlaylistHasAds(candidate.m3u8);
            }
            if (!backupHasAds && hasAdTags(candidate.m3u8)) blankHeldAdSegments(candidate.m3u8);
            const codecMismatch = isCodecMismatch(currentResolution.Codecs, candidate.codecs);
            const usableLiveSegments = codecMismatch ? 0 : countUsableLiveSegments(candidate.m3u8);
            if (!backupHasAds && (codecMismatch || usableLiveSegments === 0)) {
              debugLog("Backup candidate (" + playerType + ", " + loginLabel(signedOut) + ") rejected: " +
                (codecMismatch ? "codec mismatch" : "no usable live segments"));
            }
            const sessionNow = Date.now();
            if (streamInfo.BackupSessionReplacedAt[cacheKey]) {
              debugLog("New backup session (" + playerType + ", " + loginLabel(signedOut) + ") after replacement: " + (backupHasAds ? "has ads too (its own preroll)" : "clean"));
              delete streamInfo.BackupSessionReplacedAt[cacheKey];
            }

            if (!backupHasAds && hasAdTags(candidate.m3u8) && getLiveMarkerAdOver(candidate.m3u8, state.BackupLiveMarkerMinLive).over) {
              debugLog("Backup stream (" + playerType + ", " + loginLabel(signedOut) + ") is past its ad — live marker confirmed; leftover ad segments will be blanked");
            }
            if (backupHasAds) {
              candidateWasAdLaden = true;
              if (!streamInfo.BackupSessionStartedAt[cacheKey]) streamInfo.BackupSessionStartedAt[cacheKey] = sessionNow;
              if (!streamInfo.BackupSessionAdSince[cacheKey]) streamInfo.BackupSessionAdSince[cacheKey] = sessionNow;
              const sessionAdAge = sessionNow - streamInfo.BackupSessionAdSince[cacheKey];
              if (!shouldKeepAdLadenSession(streamInfo, brk, playerType, cacheKey, sessionNow)) {
                streamInfo.BackupEncodingsM3U8Cache[cacheKey] = null;
                streamInfo.BackupSessionReplacedAt[cacheKey] = sessionNow;
                streamInfo.LastFreshProbeAt = sessionNow;
                debugLog("Backup session (" + playerType + ", " + loginLabel(signedOut) + ") replaced after " + Math.round(sessionAdAge / 1000) + "s of ads (session " + Math.round((sessionNow - streamInfo.BackupSessionStartedAt[cacheKey]) / 1000) + "s old) — requesting a new session");
              } else if (state.KeepBackupSessions && state.StaggeredBackupSessions && sessionAdAge >= BACKUP_SESSION_MAX_AD_AGE_MS && !streamInfo.LoggedWholeBreakKeepThisBreak) {
                streamInfo.LoggedWholeBreakKeepThisBreak = true;
                debugLog("Backup sessions kept past " + Math.round(BACKUP_SESSION_MAX_AD_AGE_MS / 1000) + "s of ads — one stale session gets a fresh token every " + Math.round(FRESH_PROBE_INTERVAL_MS / 1000) + "s (StaggeredBackupSessions)");
              }
              const contamKey = backupContaminationKey(playerType, signedOut);
              if (!brk.ContaminatedTypes.has(contamKey)) {
                brk.ContaminatedTypes.add(contamKey);
                debugLog("Backup stream (" + playerType + ", " + loginLabel(signedOut) + ") also has ads — keeping its session to recheck without a new token");
              }
              // Only candidates with live segments that survive filtering may be committed.
              if (usableLiveSegments > 0) {
                const adLadenCandidate = { ...candidate, signedOut };
                if (brk.ActiveBackupPlayerType === playerType && brk.ActiveBackupSignedOut === signedOut) {
                  modeActiveAdLaden = adLadenCandidate;
                }
                if (usableLiveSegments > modeBestAdLadenLiveSegments) {
                  modeBestAdLaden = adLadenCandidate;
                  modeBestAdLadenLiveSegments = usableLiveSegments;
                }
              } else {
                unusableCandidateSeen = true;
              }
              break;
            }

            // A playlist without ad markers is not evidence that every backup is ad-laden.
            modeAllAdLaden = false;
            if (usableLiveSegments > 0 && (state.SimulatedAdsDepth === 0 || playerTypeIndex >= state.SimulatedAdsDepth - 1)) {
              candidate.signedOut = signedOut;
              const hadOwnAds = brk.ContaminatedTypes.has(backupContaminationKey(playerType, signedOut));
              if (isLowQualityPlayerType(playerType)) {
                found = candidate;
                foundClean = true;
                modeAllAdLaden = false;
                if (brk.ConsecutiveAllStrippedPolls >= 1) noteCleanDuringFreeze(brk, playerType, signedOut);
                break;
              }
              if (brk.ConsecutiveAllStrippedPolls >= 1) noteCleanDuringFreeze(brk, playerType, signedOut);
              found = candidate;
              foundClean = true;
              if (signedOut !== preferredSignedOut && !hadOwnAds) {
                streamInfo.SignedInBackupMode = !signedOut;
                if (!brk.LoggedBackupLoginWinThisBreak) {
                  brk.LoggedBackupLoginWinThisBreak = true;
                  debugLog("" + (signedOut ? "Signed-out" : "Signed-in") + " backup (" + playerType + ") was clean immediately while the other token kind had ads — preferring this kind for future breaks");
                }
              } else if (signedOut !== preferredSignedOut && hadOwnAds) {
                if (!brk.LoggedBackupLoginWinThisBreak) {
                  brk.LoggedBackupLoginWinThisBreak = true;
                  debugLog("" + (signedOut ? "Signed-out" : "Signed-in") + " backup (" + playerType + ") became clean after its own ad — using it for this break only");
                }
              } else {
                streamInfo.SignedInBackupMode = !signedOut;
              }
              break;
            }
            if (usableLiveSegments === 0) unusableCandidateSeen = true;
            break;
          }

          streamInfo.BackupEncodingsM3U8Cache[cacheKey] = null;
          if (isFreshM3u8) break;
        }
        if (!candidateWasAdLaden) modeAllAdLaden = false;
      }

      if (signedOut && brk.SignedOutRefusals >= SIGNED_OUT_MAX_REFUSALS) modeAllAdLaden = false;
      modeResults.push(modeAllAdLaden);
      const modeFallback = modeActiveAdLaden || modeBestAdLaden;
      if (modeFallback) {
        adLadenFallbacks.push({ backup: modeFallback, usableLiveSegments: modeActiveAdLaden ? countUsableLiveSegments(modeActiveAdLaden.m3u8) : modeBestAdLadenLiveSegments, signedOut });
      }

      if (!foundClean && modeIndex === 0 && modesToTry.length > 1) {
        if (!brk.LoggedBackupLoginSwitchThisBreak) {
          brk.LoggedBackupLoginSwitchThisBreak = true;
          debugLog("No clean " + loginLabel(signedOut, "-") + " backup — trying " + loginLabel(!signedOut, "-") + " backups in the same search");
        }
      }
    }

    // All candidate playlists must have been checked and contain ad markers before
    // declaring the whole backup pool contaminated. Missing tokens/fetch failures do
    // not count as proof that a stream has ads.
    const confirmedAllBackupsAdLaden = !foundClean && modeResults.length === modesToTry.length && modeResults.every(Boolean);
    if (foundClean) {
      brk.AllBackupsAdLaden = false;
    } else if (confirmedAllBackupsAdLaden) {
      brk.AllBackupsAdLaden = true;
      if (!brk.LoggedAllBackupsAdLadenThisBreak) {
        brk.LoggedAllBackupsAdLadenThisBreak = true;
        debugLog("Every tested backup session carries ads — will not replay cached recovery segments while waiting for a clean session");
      }
    }

    // Prefer the original token kind when both pools are ad-laden. If that pool has
    // no usable live segments at all, the other pool may provide a filtered fallback.
    if (!foundClean && adLadenFallbacks.length > 0) {
      const fallback = adLadenFallbacks[0];
      found = fallback.backup;
      debugLog("No ad-free backup found — keeping " + found.playerType + " (" + loginLabel(found.signedOut, "-") + ") as filtered fallback (" + fallback.usableLiveSegments + " usable live segments)");
    }

    if (found) {
      return { ...found, searchStartedAt: backupSearchStart, coldTokenFetches: backupColdTokenFetches };
    }
    if (brk.ContaminatedTypes.size > 0 || unusableCandidateSeen) {
      debugLog("No backup playlist contains usable live segments after filtering — keeping the current player stream");
    } else {
      debugLog("No ad-free backup stream found — ads may leak. Tried: " + backupOrder(streamInfo, brk, preferredSignedOut, isDoingMinimalRequests).join(", "));
    }
    return null;
  }
  async function fetchBackupEncodings(streamInfo, brk, playerType, realFetch, signedOut, cacheKey) {
    try {
      let spat = null;
      if (signedOut) {
        spat = await fetchSignedOutToken(streamInfo, brk, playerType);
        if (!spat) return null;
      } else {
        const accessTokenResponse = await getAccessToken(streamInfo.ChannelName, playerType);
        if (accessTokenResponse.status !== 200) {
          let errorBody = "";
          try { errorBody = " — " + (await accessTokenResponse.text()).substring(0, 200); } catch {}
          debugLog("Access token HTTP " + accessTokenResponse.status + " for " + playerType + (accessTokenResponse.status === 403 ? " (integrity: " + (state.ClientIntegrityHeader ? "present" : "missing") + ")" : "") + errorBody);
          recordTokenFetchFailure(streamInfo, brk, cacheKey);
          return null;
        }
        const accessToken = await accessTokenResponse.json();
        spat = accessToken?.data?.streamPlaybackAccessToken || accessToken?.streamPlaybackAccessToken || null;
        if (!spat) {
          const errInfo = accessToken?.errors ? " errors: " + JSON.stringify(accessToken.errors).substring(0, 300) : "";
          debugLog("GQL response missing streamPlaybackAccessToken for " + playerType + ". Response keys: " + JSON.stringify(Object.keys(accessToken || {})) + errInfo);
          return "missing-token";
        }
      }
      return await fetchUsherEncodings(streamInfo, brk, playerType, spat, signedOut, realFetch, cacheKey);
    } catch (err) {
      debugLog("Access token failed for " + playerType + " (" + loginLabel(signedOut) + ")" + ": " + err.message);
      recordTokenFetchFailure(streamInfo, brk, cacheKey);
      return null;
    }
  }
  var SIGNED_OUT_MAX_REFUSALS = 2;
  async function fetchSignedOutToken(streamInfo, brk, playerType) {
    let refusal;
    try {
      const response = await getAccessToken(streamInfo.ChannelName, playerType, brk.SignedOutDeviceId);
      if (response.status === 200) {
        const json = await response.json();
        const spat = json?.data?.streamPlaybackAccessToken || json?.streamPlaybackAccessToken;
        if (spat) return spat;
        refusal = "no token" + (json?.errors ? ": " + JSON.stringify(json.errors).substring(0, 200) : "");
      } else {
        refusal = "HTTP " + response.status;
      }
    } catch (err) {
      refusal = err.message;
    }
    noteOptionalBackupSignedOutRefusal(brk, playerType, refusal);
    return null;
  }
  function noteSignedOutRefusal(brk, playerType, refusal) {
    brk.SignedOutRefusals++;
    debugLog(
      "Signed-out token refused for " + playerType + " (" + refusal + ")" + (brk.SignedOutRefusals >= SIGNED_OUT_MAX_REFUSALS ? " — asking signed in for the rest of this break" : " — asking signed in instead")
    );
  }
  // Limit backup-network waits so a stalled CDN response cannot leave SourceDiscoveryBusy
  // set forever and prevent later sessions or an ad-break search from running.
  var BACKUP_REQUEST_TIMEOUT_MS = 8e3;
  async function fetchTextWithTimeout(realFetch, url, timeoutMs = BACKUP_REQUEST_TIMEOUT_MS) {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await realFetch(url, { signal: controller.signal });
      const text = await response.text();
      return { response, text };
    } finally {
      clearTimeout(timeoutId);
    }
  }

  async function fetchUsherEncodings(streamInfo, brk, candidate, spat, signedOut, realFetch, cacheKey) {
    const parsedCandidate = parseBackupCandidate(candidate);
    const urlInfo = new URL(
      "https://usher.ttvnw.net/api/" + (state.V2API ? "v2/" : "") + "channel/hls/" + streamInfo.ChannelName + ".m3u8" + streamInfo.UsherParams
    );
    urlInfo.searchParams.set("sig", spat.signature);
    urlInfo.searchParams.set("token", spat.value);
    if (parsedCandidate.hasPlatformSuffix) {
      urlInfo.searchParams.set("player_type", parsedCandidate.playerType);
    }
    if (signedOut) {
      urlInfo.searchParams.set("play_session_id", randomDeviceId());
      urlInfo.searchParams.set("p", String(Math.floor(Math.random() * 9999999)));
    }
    const { response: encodingsM3u8Response, text: encodingsM3u8 } = await fetchTextWithTimeout(realFetch, urlInfo.href);
    if (encodingsM3u8Response.status !== 200) {
      if (signedOut) {
        noteOptionalBackupSignedOutRefusal(brk, candidate, "usher HTTP " + encodingsM3u8Response.status);
      } else {
        debugLog("Usher HTTP " + encodingsM3u8Response.status + " for " + candidate);
        recordTokenFetchFailure(streamInfo, brk, cacheKey);
      }
      return null;
    }
    streamInfo.BackupEncodingsM3U8Cache[cacheKey] = encodingsM3u8;
    streamInfo.BackupSessionStartedAt[cacheKey] = Date.now();
    delete streamInfo.BackupSessionAdSince[cacheKey];
    streamInfo.ConsecutiveTokenFetchFailures = 0;
    streamInfo.LoggedTokenFailureStreak = false;
    if (signedOut && !brk.LoggedSignedOutTokens) {
      brk.LoggedSignedOutTokens = true;
      debugLog("Backup tokens requested signed out (no login, integrity or session headers)");
    } else if (!signedOut && !brk.LoggedSignedInTokens) {
      brk.LoggedSignedInTokens = true;
      debugLog("Backup tokens requested signed in (page login and session headers)");
    }
    return encodingsM3u8;
  }
  async function fetchBackupPlaylist(encodingsM3u8, playerType, currentResolution, realFetch) {
    try {
      const variant = getStreamVariantForResolution(encodingsM3u8, currentResolution);
      const streamM3u8Url = variant?.url;
      if (!variant || !streamM3u8Url) {
        throw new Error("no variant playlist in the backup encodings");
      }
      const { response: streamM3u8Response, text: m3u8 } = await fetchTextWithTimeout(realFetch, streamM3u8Url);
      if (streamM3u8Response.status !== 200) {
        debugLog(
          "Backup stream fetch failed for " + playerType + " (status " + streamM3u8Response.status + ")"
        );
        return null;
      }
      return m3u8 ? { playerType, m3u8, codecs: variant.codecs } : null;
    } catch (err) {
      debugLog("Backup stream error for " + playerType + ": " + err.message);
      return null;
    }
  }
  function getBackupPlaylistRejectionReason(candidate, currentResolution) {
    if (!candidate || typeof candidate.m3u8 !== "string" || !candidate.m3u8) {
      return "playlist fetch failed or returned no media playlist";
    }
    if (backupPlaylistHasAds(candidate.m3u8)) {
      return "ad markers indicate the playlist is still carrying ads";
    }
    if (hasAdTags(candidate.m3u8) &&
        !getLiveMarkerAdOver(candidate.m3u8, state.BackupLiveMarkerMinLive).over) {
      return "ad tags remain without a confirmed live-resume marker";
    }
    if (isCodecMismatch(currentResolution.Codecs, candidate.codecs)) {
      return "codec mismatch";
    }
    if (countUsableLiveSegments(candidate.m3u8) <= 0) {
      return "no usable live segments";
    }
    return null;
  }

  async function confirmStableBackupPlaylist(firstCandidate, encodingsM3u8, playerType, currentResolution, realFetch) {
    await new Promise((resolve) => setTimeout(resolve, BACKUP_STABILITY_CONFIRM_DELAY_MS));
    const secondCandidate = await fetchBackupPlaylist(encodingsM3u8, playerType, currentResolution, realFetch);
    const rejectionReason = getBackupPlaylistRejectionReason(secondCandidate, currentResolution);
    if (rejectionReason) {
      return { candidate: null, reason: rejectionReason };
    }
    const firstSequence = getPlaylistMediaSequence(firstCandidate.m3u8);
    const secondSequence = getPlaylistMediaSequence(secondCandidate.m3u8);
    if (firstSequence !== null && secondSequence !== null && secondSequence < firstSequence) {
      return { candidate: null, reason: "media sequence moved backwards between snapshots" };
    }
    return { candidate: secondCandidate, reason: null };
  }

  async function confirmStableLiveMarkerBackup(firstCandidate, encodingsM3u8, playerType, currentResolution, realFetch) {
    const firstMarker = getLiveMarkerAdOver(firstCandidate.m3u8, state.BackupLiveMarkerMinLive);
    if (!firstMarker.over) return null;
    // A short gap lets a subsequent playlist snapshot independently confirm that
    // the stream remains live, rather than trusting one transient marker transition.
    await new Promise((resolve) => setTimeout(resolve, BACKUP_STABILITY_CONFIRM_DELAY_MS));
    const secondCandidate = await fetchBackupPlaylist(encodingsM3u8, playerType, currentResolution, realFetch);
    if (!secondCandidate) return null;
    const secondHasAdTags = hasAdTags(secondCandidate.m3u8);
    if (backupPlaylistHasAds(secondCandidate.m3u8)) return null;
    if (secondHasAdTags && !getLiveMarkerAdOver(secondCandidate.m3u8, state.BackupLiveMarkerMinLive).over) return null;
    if (countUsableLiveSegments(secondCandidate.m3u8) <= 0) return null;
    const firstSequence = getPlaylistMediaSequence(firstCandidate.m3u8);
    const secondSequence = getPlaylistMediaSequence(secondCandidate.m3u8);
    if (firstSequence !== null && secondSequence !== null && secondSequence < firstSequence) return null;
    return secondCandidate;
  }
  function noteCleanDuringFreeze(brk, playerType, signedOut) {
    const prevType = brk.LastCommittedBackupPlayerType;
    const prevSignedOut = brk.LastCommittedBackupSignedOut;
    if (prevType && (prevType !== playerType || prevSignedOut !== signedOut)) {
      debugLog("Cycle switched to different clean backup session (" + playerType + ", " + loginLabel(signedOut) + ", was " + prevType + ", " + loginLabel(prevSignedOut) + ") during freeze — recovered without reload");
      brk.CycleRescued = true;
    } else {
      debugLog("Same backup session (" + playerType + ", " + loginLabel(signedOut) + ") became clean during freeze — natural recovery");
    }
  }
  function commitBackup(streamInfo, brk, backup, searchStartedAt, coldTokenFetches) {
    const backupPlayerType = backup.playerType;
    const signedOut = backup.signedOut === true;
    brk.LastCommittedBackupPlayerType = backupPlayerType;
    brk.LastCommittedBackupSignedOut = signedOut;
    if (brk.ActiveBackupPlayerType === backupPlayerType && brk.ActiveBackupSignedOut === signedOut) {
      return;
    }
    brk.ActiveBackupPlayerType = backupPlayerType;
    brk.ActiveBackupSignedOut = signedOut;
    const lowQuality = isLowQualityPlayerType(backupPlayerType);
    if (state.PinBackupPlayerType && !lowQuality) {
      streamInfo.PinnedBackupPlayerType = backupPlayerType;
    }
    debugLog(
      `Blocking${brk.IsMidroll ? " midroll " : " "}ads (${backupPlayerType}) — backup found in ${Date.now() - searchStartedAt}ms${coldTokenFetches > 0 ? ` (cold cache: ${coldTokenFetches} token fetch${coldTokenFetches > 1 ? "es" : ""})` : " (cached session)"}${signedOut ? " (signed-out token)" : " (signed-in token)"}`
    );
    if (backupPlayerType === "picture-by-picture") {
      postToPage({
        key: "WatchPipBackupPlayback",
        value: { channelName: streamInfo.ChannelName, breakStartedAt: brk.StartedAt, playerType: backupPlayerType }
      });
    } else if (!lowQuality) {
      postToPage({ key: "StopPipBackupPlaybackWatch", value: { breakStartedAt: brk.StartedAt } });
      if (brk.UnusableBackupPlayerTypes.has("picture-by-picture")) {
        debugLog("Source backup (" + backupPlayerType + ") committed after PIP failed — using the full-quality stream for this ad break");
      }
    }
    if (brk.Path === "escaped") {
      const qualityTier = lowQuality ? "360p" : "Source";
      debugLog("Post-escape backup: " + backupPlayerType + " (" + qualityTier + ") — recovered from sticky-path freeze");
    } else if (lowQuality && state.PreferLowQualityBackup) {
      const sourceTypes = [...new Set([...brk.ContaminatedTypes].map((key) => key.split("|").pop()).filter((t) => !isLowQualityPlayerType(t)))];
      const sourceTried = sourceTypes.length;
      if (sourceTried === 0) {
        debugLog("Picture-in-Picture backup committed — 360p first-try (PreferLowQualityBackup)");
      } else {
        debugLog("Picture-in-Picture backup committed — 360p fallback after " + sourceTried + " Source type(s) ad-laden (PreferLowQualityBackup)");
      }
    }
  }
  function handleAdFreePoll(streamInfo, brk, textStr) {
    const reason = onAdFreePoll(brk, textStr.includes(",live"));
    if (!reason) {
      return;
    }
    if (reason === "max-wait" && brk.End) {
      debugLog(
        "Slow-path ad-end escalation — " + brk.End.bounces + " marker bounces, " + ((Date.now() - brk.End.since) / 1e3).toFixed(1) + "s since first clean poll"
      );
    } else if (reason === "no-live-segments") {
      debugLog("Backup stream has no live segments — forcing immediate reload");
    }
    endBreak(streamInfo, brk);
  }
  function endBreak(streamInfo, brk) {
    debugLog(
      "Finished blocking ads — stripped " + brk.StrippedSegments + " ad segments, duration: " + ((Date.now() - brk.StartedAt) / 1e3).toFixed(1) + "s"
    );
    if (brk.TotalAllStrippedPolls > 0) {
      const reloadInfo = brk.EarlyReloadAtPoll ? ", early reload at poll " + brk.EarlyReloadAtPoll : "";
      const wallClockFreeze = brk.FreezeStartedAt ? ((Date.now() - brk.FreezeStartedAt) / 1e3).toFixed(1) + "s wall-clock" : "unknown";
      debugLog(
        "Ad break stats: " + brk.TotalAllStrippedPolls + " all-stripped polls, freeze duration: " + wallClockFreeze + reloadInfo
      );
    }
    const hadStrippedSegments = brk.StrippedSegments > 0;
    if (!hadStrippedSegments && !brk.HasConfirmedAdAttrs) {
      streamInfo.ConsecutiveZeroStripBreaks++;
      if (streamInfo.ConsecutiveZeroStripBreaks >= 3) {
        debugLog(
          "Warning: " + streamInfo.ConsecutiveZeroStripBreaks + " consecutive unconfirmed ad breaks with 0 segments stripped — possible false positive from ad signifiers"
        );
      }
    } else {
      streamInfo.ConsecutiveZeroStripBreaks = 0;
    }
    const action = decideBreakEndAction(streamInfo, brk, state);
    postToPage({ key: "StopPipBackupPlaybackWatch", value: { breakStartedAt: brk.StartedAt } });
    streamInfo.Break = null;
    stopSourceDiscoverySessions(streamInfo);
    streamInfo.ActiveFallbackBackup = null;
    streamInfo.CodecSwap = "native";
    if (!hadStrippedSegments) {
      debugLog("CSAI-only ad break (stripped 0) — no MediaSource flush needed");
    }
    if (action.action === "reload") {
      debugLog("End-of-break reload: " + action.reason);
      streamInfo.LastPlayerReload = Date.now();
      requestReload(action.kind);
    } else if (action.action === "pause-play") {
      if (hadStrippedSegments) {
        debugLog("End-of-break hard reload skipped — clean backup cycle was rescued quickly; using pause/play recovery");
      }
      postToPage({ key: "PauseResumePlayer" });
    }
  }
  function postBanner(streamInfo, activeBackupPlayerType) {
    const brk = streamInfo.Break;
    postToPage({
      key: "UpdateAdBlockBanner",
      isMidroll: brk ? brk.IsMidroll : false,
      hasAds: !!brk,
      isStrippingAdSegments: brk ? brk.IsStripping : false,
      numStrippedAdSegments: brk ? brk.StrippedSegments : 0,
      activeBackupPlayerType: activeBackupPlayerType === void 0 ? brk?.ActiveBackupPlayerType ?? null : activeBackupPlayerType,
      allBackupsAdLaden: brk ? brk.AllBackupsAdLaden === true && !brk.End : false
    });
  }
  function recordTokenFetchFailure(streamInfo, brk, playerType) {
    brk.FailedBackupPlayerTypes.set(playerType, Date.now());
    streamInfo.ConsecutiveTokenFetchFailures++;
    if (streamInfo.ConsecutiveTokenFetchFailures >= 3 && !streamInfo.LoggedTokenFailureStreak) {
      streamInfo.LoggedTokenFailureStreak = true;
      debugLog(
        "Token fetch failed " + streamInfo.ConsecutiveTokenFetchFailures + " times consecutively across player types — possible Twitch detection / integrity rotation / rate limiting"
      );
    }
  }

  // src/worker/stream-info.ts
  function pruneStreamInfos() {
    const now = Date.now();
    for (const channelName in state.StreamInfos) {
      const streamInfo = state.StreamInfos[channelName];
      if (!streamInfo || !streamInfo.LastSeenAt || now - streamInfo.LastSeenAt > state.StreamInfoMaxAgeMs) {
        if (streamInfo && streamInfo.Urls) {
          for (const url in streamInfo.Urls) {
            delete state.StreamInfosByUrl[url];
          }
          stopSourceDiscoverySessions(streamInfo);
        }
        delete state.StreamInfos[channelName];
      }
    }
    for (const url in state.StreamInfosByUrl) {
      const streamInfo = state.StreamInfosByUrl[url];
      if (state.StreamInfos[streamInfo.ChannelName] !== streamInfo) {
        delete state.StreamInfosByUrl[url];
      }
    }
  }
  function createStreamInfo(channelName, encodingsM3u8, usherParams) {
    return {
      ChannelName: channelName,
      CreatedAt: Date.now(),
      LastSeenAt: Date.now(),
      EncodingsM3U8: encodingsM3u8,
      UsherParams: usherParams,
      Urls: /* @__PURE__ */ Object.create(null),
      ModifiedM3U8: null,
      CodecSwap: "native",
      Break: null,
      ConsecutiveZeroStripBreaks: 0,
      LastAdCachePruneAt: 0,
      LastCleanNativeM3U8: null,
      LastCleanNativePlaylistAt: 0,
      BackupEncodingsM3U8Cache: /* @__PURE__ */ Object.create(null),
      BackupSessionStartedAt: /* @__PURE__ */ Object.create(null),
      SourceDiscoveryStartTimer: null,
      SourceDiscoveryTimer: null,
      SourceDiscoveryBusy: false,
      SourceDiscoveryTarget: null,
      SourceDiscoveryFetch: null,
      SourceDiscoveryContexts: /* @__PURE__ */ Object.create(null),
      SourceDiscoveryStatuses: /* @__PURE__ */ Object.create(null),
      ActiveFallbackBackup: null,
      SourceDiscoveryBreak: null,
      SourceCandidateHistory: /* @__PURE__ */ Object.create(null),
      SourceDiscoveryRetryAt: /* @__PURE__ */ Object.create(null),
      SourceDiscoveryCleanCount: /* @__PURE__ */ Object.create(null),
      BackupSessionAdSince: /* @__PURE__ */ Object.create(null),
      BackupSessionReplacedAt: /* @__PURE__ */ Object.create(null),
      LastFreshProbeAt: 0,
      LoggedWholeBreakKeepThisBreak: false,
      SignedInBackupMode: false,
      BackupSearch: null,
      PinnedBackupPlayerType: null,
      LastPlayerReload: 0,
      ReloadPending: false,
      HasCheckedUnknownTags: false,
      LoggedOfflineTransition: false,
      ConsecutiveTokenFetchFailures: 0,
      LoggedTokenFailureStreak: false,
      LoggedAdCacheSize1k: false
    };
  }

  // src/worker/fetch-hook.ts
  function makeRewrittenPlaylistResponse(originalResponse, body) {
    const headers = new Headers(originalResponse.headers);
    // Fetch exposes a decoded body. These entity headers no longer describe the
    // rewritten text and can confuse downstream playlist consumers or caches.
    for (const name of ["content-length", "content-encoding", "transfer-encoding", "content-md5", "etag", "last-modified", "content-range"]) {
      headers.delete(name);
    }
    const response = new Response(body, {
      status: originalResponse.status,
      statusText: originalResponse.statusText,
      headers
    });
    // Native Response has read-only URL/type/redirected accessors. Recreate the
    // original fetch metadata where the platform permits an own-property shadow.
    try {
      Object.defineProperties(response, {
        url: { value: originalResponse.url || "", configurable: true },
        redirected: { value: !!originalResponse.redirected, configurable: true },
        type: { value: originalResponse.type || "basic", configurable: true }
      });
    } catch {
    }
    return response;
  }
  async function passThroughOnError(kind, originalResponse, originalText, rewrite) {
    try {
      return makeRewrittenPlaylistResponse(originalResponse, await rewrite());
    } catch (err) {
      debugLog(
        "Failed to process " + kind + " — passing it through unmodified: " + err.message
      );
      return makeRewrittenPlaylistResponse(originalResponse, originalText);
    }
  }
  async function probePlaylistCache(realFetch, probeUrl) {
    const controller = new AbortController();
    const timeoutMs = 3e3;
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await realFetch(probeUrl, { signal: controller.signal });
      const alive = response.status === 200;
      // The probe only needs response headers. Cancel the body to avoid downloading
      // the master playlist a second time just to test whether the cached URL is alive.
      try {
        const cancelResult = response.body?.cancel?.();
        if (cancelResult && typeof cancelResult.catch === "function") cancelResult.catch(() => {});
      } catch {
      }
      return alive;
    } catch {
      return false;
    } finally {
      clearTimeout(timeoutId);
    }
  }
  function getWorkerFetchUrl(input) {
    try {
      if (typeof input === "string") return input;
      if (typeof URL !== "undefined" && input instanceof URL) return input.href;
      if (typeof Request !== "undefined" && input instanceof Request) return input.url;
    } catch {
    }
    return "";
  }
  function replaceWorkerFetchUrl(input, nextUrl) {
    if (typeof input === "string") return nextUrl;
    if (typeof URL !== "undefined" && input instanceof URL) return new URL(nextUrl);
    if (typeof Request !== "undefined" && input instanceof Request) return new Request(nextUrl, input);
    return nextUrl;
  }
  function hookWorkerFetch() {
    debugLog("hookWorkerFetch (vaft)");
    const BLANK_MP4 = new Blob(
      [
        Uint8Array.from(
          atob(
            "AAAAKGZ0eXBtcDQyAAAAAWlzb21tcDQyZGFzaGF2YzFpc282aGxzZgAABEltb292AAAAbG12aGQAAAAAAAAAAAAAAAAAAYagAAAAAAABAAABAAAAAAAAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAADAAABqHRyYWsAAABcdGtoZAAAAAMAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAURtZGlhAAAAIG1kaGQAAAAAAAAAAAAAAAAAALuAAAAAAFXEAAAAAAAtaGRscgAAAAAAAAAAc291bgAAAAAAAAAAAAAAAFNvdW5kSGFuZGxlcgAAAADvbWluZgAAABBzbWhkAAAAAAAAAAAAAAAkZGluZgAAABxkcmVmAAAAAAAAAAEAAAAMdXJsIAAAAAEAAACzc3RibAAAAGdzdHNkAAAAAAAAAAEAAABXbXA0YQAAAAAAAAABAAAAAAAAAAAAAgAQAAAAALuAAAAAAAAzZXNkcwAAAAADgICAIgABAASAgIAUQBUAAAAAAAAAAAAAAAWAgIACEZAGgICAAQIAAAAQc3R0cwAAAAAAAAAAAAAAEHN0c2MAAAAAAAAAAAAAABRzdHN6AAAAAAAAAAAAAAAAAAAAEHN0Y28AAAAAAAAAAAAAAeV0cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAACAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAoAAAAFoAAAAAAGBbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAA9CQAAAAABVxAAAAAAALWhkbHIAAAAAAAAAAHZpZGUAAAAAAAAAAAAAAABWaWRlb0hhbmRsZXIAAAABLG1pbmYAAAAUdm1oZAAAAAEAAAAAAAAAAAAAACRkaW5mAAAAHGRyZWYAAAAAAAAAAQAAAAx1cmwgAAAAAQAAAOxzdGJsAAAAoHN0c2QAAAAAAAAAAQAAAJBhdmMxAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAoABaABIAAAASAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAGP//AAAAOmF2Y0MBTUAe/+EAI2dNQB6WUoFAX/LgLUBAQFAAAD6AAA6mDgAAHoQAA9CW7y4KAQAEaOuPIAAAABBzdHRzAAAAAAAAAAAAAAAQc3RzYwAAAAAAAAAAAAAAFHN0c3oAAAAAAAAAAAAAAAAAAAAQc3RjbwAAAAAAAAAAAAAASG12ZXgAAAAgdHJleAAAAAAAAAABAAAAAQAAAC4AAAAAAoAAAAAAACB0cmV4AAAAAAAAAAIAAAABAACCNQAAAAACQAAA"
          ),
          (c) => c.charCodeAt(0)
        )
      ],
      { type: "video/mp4" }
    );
    const realFetch = fetch;
    const hook = async function(input, options) {
      const inputUrl = getWorkerFetchUrl(input);
      if (!inputUrl) return realFetch.apply(this, arguments);
      if (state.AdSegmentCache.has(inputUrl)) {
        return new Response(BLANK_MP4);
      }
      let requestInput = input;
      let requestUrl = inputUrl.trimEnd();
      if (requestUrl.endsWith("m3u8")) {
        const response = await realFetch.call(this, requestInput, options);
        if (response.status !== 200) {
          return response;
        }
        const text = await response.text();
        return passThroughOnError(
          "media playlist",
          response,
          text,
          async () => processM3U8(requestUrl, text, realFetch)
        );
      } else if (requestUrl.includes("/channel/hls/") && !requestUrl.includes("picture-by-picture")) {
        state.V2API = requestUrl.includes("/api/v2/");
        const parsedUrl = new URL(requestUrl);
        const channelName = parsedUrl.pathname.match(/([^/]+)(?=\.\w+$)/)?.[0];
        if (isManuallyBypassedChannelName(channelName)) {
          // Clear any stale mapping from a previous visit so media playlists and
          // segment requests for this channel pass through unmodified as well.
          const previousInfo = state.StreamInfos[channelName];
          if (previousInfo) {
            for (const knownUrl in state.StreamInfosByUrl) {
              if (state.StreamInfosByUrl[knownUrl] === previousInfo) delete state.StreamInfosByUrl[knownUrl];
            }
            delete state.StreamInfos[channelName];
          }
          state.AdSegmentCache.clear();
          return realFetch.apply(this, arguments);
        }
        if (state.ForceAccessTokenPlayerType) {
          parsedUrl.searchParams.delete("parent_domains");
          const rewrittenUrl = parsedUrl.toString();
          if (rewrittenUrl !== requestUrl) {
            try {
              requestInput = replaceWorkerFetchUrl(requestInput, rewrittenUrl);
              requestUrl = rewrittenUrl;
            } catch {
              // If a Request cannot be safely cloned, preserve Twitch's original request.
              requestInput = input;
              requestUrl = inputUrl;
            }
          }
        }
        const response = await realFetch.call(this, requestInput, options);
        if (response.status !== 200) {
          return response;
        }
        const encodingsM3u8 = await response.text();
        return passThroughOnError("master playlist", response, encodingsM3u8, async () => {
          const serverTime = getServerTimeFromM3u8(encodingsM3u8);
          let streamInfo = state.StreamInfos[channelName];
          if (streamInfo != null) {
            const probeUrl = streamInfo.EncodingsM3U8.match(/^https:.*\.m3u8$/m)?.[0] || streamInfo.EncodingsM3U8.match(/^https:\/\/\S+$/m)?.[0];
            let cacheAlive = false;
            if (probeUrl) {
              cacheAlive = await probePlaylistCache(realFetch, probeUrl);
            }
            if (!cacheAlive) {
              streamInfo = null;
            }
          }
          if (streamInfo == null) {
            debugLog(
              "New stream session — channel: " + channelName + ", API: " + (state.V2API ? "v2" : "v1")
            );
            state.StreamInfos[channelName] = streamInfo = createStreamInfo(
              channelName,
              encodingsM3u8,
              parsedUrl.search
            );
            const resolutionList = [];
            for (const { url: url2, resolution } of parseMasterVariants(encodingsM3u8)) {
              if (resolution) {
                streamInfo.Urls[url2] = resolution;
                resolutionList.push(resolution);
              }
              state.StreamInfosByUrl[url2] = streamInfo;
            }
            if (resolutionList.length === 0) {
              debugLog(
                "No resolutions parsed from encodings m3u8 — Twitch may have changed the format"
              );
            }
            streamInfo.ModifiedM3U8 = buildAvcOnlyMaster(encodingsM3u8, resolutionList);
          }
          streamInfo.LastSeenAt = Date.now();
          return replaceServerTimeInM3u8(
            streamInfo.CodecSwap !== "native" && streamInfo.ModifiedM3U8 || streamInfo.EncodingsM3U8,
            serverTime
          );
        });
      }
      return realFetch.apply(this, arguments);
    };

    return installHook(self, "fetch", hook, "worker fetch", debugLog);
  }

  // src/worker/index.ts
  var workerString = getWasmWorkerJs(__vaftInit.twitchBlobUrl, workerSourceCache);
  if (!self.__tasPruneInterval) {
    self.__tasPruneInterval = setInterval(pruneStreamInfos, 5 * 60 * 1e3);
  }
  Object.assign(state, __vaftInit.config);
  self.addEventListener("message", function(e) {
    const data = e?.data;
    if (!data || typeof data !== "object" || typeof data.key !== "string") return;
    const headerRelay = GQL_HEADER_RELAYS.find((relay) => relay.key === data.key);
    if (headerRelay) {
      state[headerRelay.field] = data.value;
    } else if (data.key === "FetchResponse") {
      const responseData = data.value;
      if (!responseData || typeof responseData !== "object" || typeof responseData.id !== "string") return;
      const pending = pendingFetchRequests.get(responseData.id);
      if (pending) {
        const { resolve, reject, timeoutId } = pending;
        clearTimeout(timeoutId);
        pendingFetchRequests.delete(responseData.id);
        if (responseData.error) {
          reject(new Error(responseData.error));
        } else {
          const ok = responseData;
          const response = new Response(ok.body, {
            status: ok.status,
            statusText: ok.statusText,
            headers: ok.headers
          });
          try {
            Object.defineProperty(response, "url", { value: ok.url || "", configurable: true });
            Object.defineProperty(response, "redirected", {
              value: !!ok.redirected,
              configurable: true
            });
            Object.defineProperty(response, "type", {
              value: ok.type || "basic",
              configurable: true
            });
          } catch {
          }
          resolve(response);
        }
      }
    } else if (data.key === "TriggeredPlayerReload") {
      for (const channel in state.StreamInfos) {
        state.StreamInfos[channel].ReloadPending = true;
      }
    } else if (data.key === "UpdatePageVisibility") {
      const wasHidden = state.PageHidden === true;
      state.PageHidden = data.value === true;
      if (wasHidden !== state.PageHidden) {
        debugLog("Warm Source discovery " + (state.PageHidden ? "paused" : "resumed") + " because the Twitch tab became " + (state.PageHidden ? "hidden" : "visible"));
      }
      if (!state.PageHidden) {
        for (const streamInfo of Object.values(state.StreamInfos)) {
          if (streamInfo && streamInfo.Break && streamInfo.SourceDiscoveryBreak === streamInfo.Break) {
            pollSourceDiscoverySessions(streamInfo).catch((err) =>
              debugLog("Source discovery resume failed: " + (err && err.message || err))
            );
          }
        }
      }
    } else if (data.key === "PipPlaybackFailed") {
      const value = data.value;
      if (!value || !Number.isFinite(value.breakStartedAt)) return;
      let streamInfo = value.channelName ? state.StreamInfos[value.channelName] : null;
      if (!streamInfo || !streamInfo.Break || streamInfo.Break.StartedAt !== value.breakStartedAt) {
        streamInfo = Object.values(state.StreamInfos).find((candidate) =>
          candidate && candidate.Break && candidate.Break.StartedAt === value.breakStartedAt &&
          (!value.channelName || candidate.ChannelName === value.channelName)
        ) || null;
      }
      const brk = streamInfo && streamInfo.Break;
      if (!brk || brk.StartedAt !== value.breakStartedAt ||
          brk.UnusableBackupPlayerTypes.has("picture-by-picture")) return;
      brk.UnusableBackupPlayerTypes.add("picture-by-picture");
      brk.PipFailoverStartedAt ||= Date.now();
      if (streamInfo.ActiveFallbackBackup && streamInfo.ActiveFallbackBackup.brk === brk &&
          streamInfo.ActiveFallbackBackup.playerType === "picture-by-picture") {
        streamInfo.ActiveFallbackBackup = null;
      }
      debugLog("PIP playback watchdog failed (" + (value.reason || "video did not advance") + ") — PIP disabled for this break; Source candidates remain eligible");
    } else if (data.key === "ReloadResult") {
      if (data.value && Number.isSafeInteger(data.value.requestId)) {
        settleReload(data.value.requestId, data.value.outcome);
      }
    } else if (data.key === "SimulateAds") {
      state.SimulatedAdsDepth = data.value;
      debugLog("SimulatedAdsDepth: " + state.SimulatedAdsDepth);
    } else if (data.key === "AllSegmentsAreAdSegments") {
      state.AllSegmentsAreAdSegments = !state.AllSegmentsAreAdSegments;
      debugLog("AllSegmentsAreAdSegments: " + state.AllSegmentsAreAdSegments);
    }
  });
  var hooked = false;
  try {
    hooked = hookWorkerFetch();
  } catch (e) {
    console.error("[AD DEBUG] Worker fetch hook setup failed:", e);
  }
  if (!hooked) {
    debugLog("Worker fetch not hooked: ads will not be blocked in this worker");
  }
  try {
    (0, eval)(workerString);
  } catch (e) {
    console.error("[AD DEBUG] Worker eval failed — Twitch player logic not loaded:", e);
  }
})();
  }

  // src/page/worker-hook.ts
  var workerStringConflicts = [
    "twitch",
    "isVariantA"
    // TwitchNoSub
  ];
  var workerStringReinsert = [
    "isVariantA",
    // TwitchNoSub (prior to (0.9))
    "besuper/",
    // TwitchNoSub (0.9)
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal marker string from TwitchNoSub's worker source
    "${patch_url}"
    // TwitchNoSub (0.9.1)
  ];
  function getCleanWorker(worker) {
    let root = null;
    let parent = null;
    let proto = worker;
    while (proto) {
      const workerString = proto.toString();
      if (workerStringConflicts.some((x) => workerString.includes(x))) {
        if (parent !== null) {
          try {
            Object.setPrototypeOf(parent, Object.getPrototypeOf(proto));
          } catch {
          }
        }
      } else {
        if (root === null) {
          root = proto;
        }
        parent = proto;
      }
      proto = Object.getPrototypeOf(proto);
    }
    return root;
  }
  function getWorkersForReinsert(worker) {
    const result = [];
    let proto = worker;
    while (proto) {
      const workerString = proto.toString();
      if (workerStringReinsert.some((x) => workerString.includes(x))) {
        result.push(proto);
      }
      proto = Object.getPrototypeOf(proto);
    }
    return result;
  }
  function reinsertWorkers(worker, reinsert) {
    let parent = worker;
    for (let i = 0; i < reinsert.length; i++) {
      try {
        Object.setPrototypeOf(reinsert[i], parent);
      } catch {
      }
      parent = reinsert[i];
    }
    return parent;
  }
  function isValidWorker(worker) {
    const workerString = worker.toString();
    const hasConflict = workerStringConflicts.some((x) => workerString.includes(x));
    const hasReinsert = workerStringReinsert.some((x) => workerString.includes(x));
    if (hasConflict && !hasReinsert) {
      debugLog(
        "Worker rejected — conflict string found: " + workerStringConflicts.filter((x) => workerString.includes(x)).join(", ")
      );
    }
    return !hasConflict || hasReinsert;
  }
  var injectedBlobUrl = null;
  var originalRevokeObjectURL = null;
  function hookWindowWorker() {
    if (!URL.revokeObjectURL.__tasMasked) {
      const realRevokeObjectURL = URL.revokeObjectURL;
      originalRevokeObjectURL = realRevokeObjectURL;
      const hook = maskAsNative(function(url) {
        if (url === injectedBlobUrl) return;
        return realRevokeObjectURL.call(this, url);
      }, "revokeObjectURL");
      hook.__tasMasked = true;
      installHook(URL, "revokeObjectURL", hook, "URL.revokeObjectURL", debugLog);
    }
    const reinsert = getWorkersForReinsert(window.Worker);
    const cleanWorker = getCleanWorker(window.Worker) || window.Worker;
    const newWorker = class Worker extends cleanWorker {
      constructor(twitchBlobUrl, options) {
        twitchBlobUrl = String(twitchBlobUrl);
        let isTwitchWorker = false;
        try {
          const workerUrl = new URL(twitchBlobUrl);
          const workerOrigin = new URL(workerUrl.origin);
          const workerHost = workerOrigin.hostname.toLowerCase();
          isTwitchWorker = workerOrigin.protocol === "https:" && (workerHost === "twitch.tv" || workerHost.endsWith(".twitch.tv"));
        } catch {
        }
        if (!isTwitchWorker) {
          super(twitchBlobUrl, options);
          debugLog("Non-Twitch worker skipped: " + twitchBlobUrl);
          return;
        }
        let prefetchedWorkerJs = null;
        let workerPrefetchError = null;
        try {
          prefetchedWorkerJs = getWasmWorkerJs(twitchBlobUrl, pageWorkerSourceCache);
        } catch (error) {
          workerPrefetchError = error;
        }
        if (!prefetchedWorkerJs) {
          super(twitchBlobUrl, options);
          const detail = workerPrefetchError ? ": " + (workerPrefetchError.message || String(workerPrefetchError)) : "";
          debugLog("Failed to fetch worker JS — falling back to unmodified worker" + detail);
          return;
        }
        const alreadyHooked = prefetchedWorkerJs.includes("hookWorkerFetch");
        if (alreadyHooked) {
          super(twitchBlobUrl, options);
          debugLog("Worker already hooked — reusing without re-injection");
        } else {
          debugLog("Worker intercepted — injecting ad-block hooks");
          if (injectedBlobUrl && originalRevokeObjectURL) {
            try {
              originalRevokeObjectURL.call(URL, injectedBlobUrl);
            } catch {
            }
          }
          const init = { twitchBlobUrl, config: pickSharedConfig(state) };
          const sharedHelpers = `{defaultSharedConfig:(${defaultSharedConfig.toString()}),GQL_HEADER_RELAYS:${JSON.stringify(GQL_HEADER_RELAYS)},getWasmWorkerJs:(${getWasmWorkerJs.toString()}),installHook:(${installHook.toString()}),createDebugLogger:(${createDebugLogger.toString()}),loginLabel:(${loginLabel.toString()}),manuallyBypassedChannels:${JSON.stringify([...manuallyBypassedChannels])}}`;
          const newBlobStr = `(${runWorker.toString()})(${JSON.stringify(init)},${sharedHelpers});`;
          injectedBlobUrl = URL.createObjectURL(new Blob([newBlobStr]));
          super(injectedBlobUrl, options);
        }
        twitchWorkers.length = 0;
        twitchWorkers.push(this);
        this.addEventListener("message", (e) => {
          const data = e?.data;
          if (!data || typeof data !== "object" || typeof data.key !== "string") return;
          if (data.key === "UpdateAdBlockBanner") {
            onAdBreakUpdate(data);
          } else if (data.key === "WatchPipBackupPlayback") {
            startPipBackupPlaybackWatch(data.value);
          } else if (data.key === "StopPipBackupPlaybackWatch") {
            stopPipBackupPlaybackWatch(data.value);
          } else if (data.key === "PauseResumePlayer") {
            doTwitchPlayerTask("pausePlay");
          } else if (data.key === "ReloadPlayer") {
            const { kind, requestId } = data;
            let outcome = "not-done";
            try {
              outcome = doTwitchPlayerTask("reload", kind);
            } finally {
              if (requestId) {
                this.postMessage({
                  key: "ReloadResult",
                  value: { requestId, outcome: outcome === "done" ? "reloaded" : outcome }
                });
              }
            }
          }
        });
        this.addEventListener("message", async (event) => {
          const data = event?.data;
          if (!data || typeof data !== "object" || data.key !== "FetchRequest") return;
          const fetchRequest = data.value;
          const responseData = await handleWorkerFetchRequest(fetchRequest);
          this.postMessage({
              key: "FetchResponse",
              value: responseData
          });
        });
        let crashed = false;
        this.addEventListener("error", (e) => {
          if (crashed) return;
          crashed = true;
          debugLog(
            "IVS WASM worker crashed: " + (e && e.message || "unknown error") + " — triggering hard reload to recover"
          );
          try {
            doTwitchPlayerTask("reload", "early");
          } catch (err) {
            debugLog("Worker crash recovery failed: " + err.message);
          }
        });
      }
    };
    let workerInstance = reinsertWorkers(newWorker, reinsert);
    const workerDescriptor = Object.getOwnPropertyDescriptor(window, "Worker");
    Object.defineProperty(window, "Worker", {
      get: function() {
        return workerInstance;
      },
      set: function(value) {
        if (isValidWorker(value)) {
          workerInstance = value;
        } else {
          debugLog("Attempt to set twitch worker denied");
        }
      },
      configurable: workerDescriptor?.configurable ?? true,
      enumerable: workerDescriptor?.enumerable ?? true
    });
  }
  function onAdBreakUpdate(data) {
    runtime.isActivelyStrippingAds = !!data.isStrippingAdSegments;
    if (data.hasAds !== playerBufferState.inAdBreak) {
      playerBufferState.lastBackupSwitchAt = Date.now();
      if (!data.hasAds) {
        playerBufferState.position = 0;
      }
    }
    playerBufferState.inAdBreak = !!data.hasAds;
    if (!data.hasAds) playerBufferState.pipBackupWatch = null;
    if (data.hasAds) {
      cancelDriftCorrection();
    }
    updateAdblockBanner(data);
  }
  async function handleWorkerFetchRequest(fetchRequest) {
    const requestId = fetchRequest && fetchRequest.id;
    let parsedUrl;
    try {
      parsedUrl = new URL(fetchRequest?.url);
    } catch {
      return { id: requestId, error: "Rejected invalid worker fetch URL" };
    }
    if (parsedUrl.origin !== "https://gql.twitch.tv" || parsedUrl.pathname !== "/gql" || parsedUrl.username || parsedUrl.password) {
      return { id: requestId, error: "Rejected worker fetch outside Twitch GraphQL endpoint" };
    }
    const options = fetchRequest?.options;
    if (!options || typeof options !== "object" || String(options.method || "GET").toUpperCase() !== "POST") {
      return { id: requestId, error: "Rejected invalid worker GraphQL request options" };
    }
    const controller = new AbortController();
    const timeoutMs = GQL_FETCH_TIMEOUT_MS;
    const timeoutId = setTimeout(() => controller.abort(), timeoutMs);
    try {
      if (typeof pageRealFetch !== "function") {
        return { id: requestId, error: "Original page fetch is unavailable" };
      }
      const response = await pageRealFetch.call(window, parsedUrl.href, {
        ...options,
        credentials: "omit",
        redirect: "error",
        signal: controller.signal
      });
      const responseBody = await response.text();
      return {
        id: requestId,
        status: response.status,
        statusText: response.statusText,
        ok: response.ok,
        redirected: response.redirected,
        type: response.type,
        url: response.url,
        headers: Object.fromEntries(response.headers.entries()),
        body: responseBody
      };
    } catch (error) {
      return {
        id: requestId,
        error: error.name === "AbortError" ? "GQL fetch timeout (" + timeoutMs / 1e3 + "s)" : error.message
      };
    } finally {
      clearTimeout(timeoutId);
    }
  }


  // ---------------------------------------------------------------------------
  // Page bootstrap and version guard
  // ---------------------------------------------------------------------------
  // src/page/index.ts
  // Channels listed here are deliberately left completely untouched by VAFT.
  // Keep usernames lowercase; matching is case-insensitive and covers channel subroutes.
  var manuallyBypassedChannels = new Set(["sodapoppin"]);
  function getManuallyBypassedChannel(hostname, pathname, search) {
    const host = String(hostname || "").toLowerCase();
    if (host !== "twitch.tv" && !host.endsWith(".twitch.tv")) return null;
    const segments = String(pathname || "/").split("/").filter(Boolean).map((segment) => {
      try {
        return decodeURIComponent(segment).toLowerCase();
      } catch {
        return segment.toLowerCase();
      }
    });
    const first = segments[0] || "";
    let channel = first === "popout" || first === "embed" ? segments[1] || "" : first;
    if (!channel && (host === "player.twitch.tv" || host === "embed.twitch.tv")) {
      try {
        const params = new URLSearchParams(String(search || "").replace(/^\?/, ""));
        channel = (params.get("channel") || params.get("channelName") || "").toLowerCase();
      } catch {
      }
    }
    return manuallyBypassedChannels.has(channel) ? channel : null;
  }
  function isCurrentPageManuallyBypassed() {
    return !!getManuallyBypassedChannel(
      document.location.hostname,
      document.location.pathname,
      document.location.search
    );
  }
  var ourTwitchAdSolutionsVersion = 125;
  function main() {
    let _isNested = false;
    try {
      _isNested = window.frameElement !== null || window.top?.location.href !== document.location.href;
    } catch (_e) {
      _isNested = true;
    }
    if (_isNested) {
      const _host = document.location.hostname;
      const _isEmbedContext = _host === "player.twitch.tv" || _host === "embed.twitch.tv" || document.location.pathname.startsWith("/embed/");
      if (!_isEmbedContext) {
        debugLog(
          "vaft skipped — nested frame on " + _host + document.location.pathname + " (not a Twitch embed). If you see this on twitch.tv/CHANNEL top frame, please report."
        );
        return;
      }
    }
    {
      const _clipHost = document.location.hostname;
      const _clipPath = document.location.pathname || "";
      if (_clipHost === "clips.twitch.tv" || /^\/[^/]+\/clip\/[^/]+/.test(_clipPath)) {
        debugLog("vaft skipped — clip editor page (" + _clipHost + _clipPath + ").");
        return;
      }
    }
    const _manualBypassChannel = getManuallyBypassedChannel(
      document.location.hostname,
      document.location.pathname,
      document.location.search
    );
    if (_manualBypassChannel) {
      debugLog("VAFT hooks will remain installed but pass through manually bypassed channel: " + _manualBypassChannel);
    }
    debugLog("TwitchAdSolutions VAFT 1.22.10 loading");
    if (typeof window.twitchAdSolutionsVersion !== "undefined" && window.twitchAdSolutionsVersion >= ourTwitchAdSolutionsVersion) {
      debugLog(
        "CONFLICT: vaft v" + ourTwitchAdSolutionsVersion + " skipped — another script already active (v" + window.twitchAdSolutionsVersion + "). Remove duplicate scripts."
      );
      return;
    }
    installHook(window, "twitchAdSolutionsVersion", ourTwitchAdSolutionsVersion, "window.twitchAdSolutionsVersion", debugLog);
    installHook(
      window,
      "reloadTwitchPlayer",
      () => {
        doTwitchPlayerTask("reload");
      },
      "window.reloadTwitchPlayer",
      debugLog
    );
    loadLocalStorageConfig();
    debugLog(
      "Config: ReloadPlayerAfterAd = " + state.ReloadPlayerAfterAd + ", ForceAccessTokenPlayerType = " + state.ForceAccessTokenPlayerType + ", PinBackupPlayerType = " + state.PinBackupPlayerType
    );
    hookWindowWorker();
    hookFetch();
    hookXhr();
    startBufferMonitor();
    if (document.readyState === "complete" || document.readyState === "interactive") {
      onContentLoaded();
    } else {
      window.addEventListener("DOMContentLoaded", function() {
        onContentLoaded();
      });
    }
    installHook(
      window,
      "simulateAds",
      (depth) => {
        if (depth === void 0 || depth < 0) {
          debugLog(
            "Ad depth parameter required (0 = no simulated ad, 1+ = use backup player for given depth)"
          );
          return;
        }
        postTwitchWorkerMessage("SimulateAds", depth);
      },
      "window.simulateAds",
      debugLog
    );
    installHook(
      window,
      "allSegmentsAreAdSegments",
      () => {
        postTwitchWorkerMessage("AllSegmentsAreAdSegments");
      },
      "window.allSegmentsAreAdSegments",
      debugLog
    );
  }
  main();
})();
