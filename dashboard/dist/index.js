/* Hermes Screening Room Web Dashboard plugin — plain IIFE, no build step required. */
(function () {
  "use strict";

  const SDK = window.__HERMES_PLUGIN_SDK__;
  if (!SDK) return;
  const React = SDK.React;
  const hooks = SDK.hooks || {};
  const components = SDK.components || {};
  const Button = components.Button;
  const Input = components.Input;
  const Badge = components.Badge;

  const useState = hooks.useState || React.useState;
  const useEffect = hooks.useEffect || React.useEffect;
  const useMemo = hooks.useMemo || React.useMemo;
  const useRef = hooks.useRef || React.useRef;
  const useCallback = hooks.useCallback || React.useCallback;
  const e = React.createElement;

  const PLUGIN_ID = "screening-room";
  const API_BASE = "/api/plugins/" + PLUGIN_ID;
  const TOKEN_HEADER = "X-Hermes-Assembly-Token";
  const PROFILE_HEADER = "X-Hermes-Assembly-Profile";
  const TOKEN_RE = /^[0-9a-f]{64}$/;

  function selectedProfile() {
    try {
      const params = new URLSearchParams(window.location.search || "");
      return (params.get("profile") || "").trim() || null;
    } catch {
      return null;
    }
  }

  function withProfile(path) {
    const profile = selectedProfile();
    if (!profile) return path;
    const sep = path.indexOf("?") >= 0 ? "&" : "?";
    return path + sep + "profile=" + encodeURIComponent(profile);
  }

  // Capability transport: the host injects the CLI-printed read capability
  // into the deep link (the only in-repo producer is `view-token`), or a host
  // SDK may expose it directly. On load we promote a well-formed value into an
  // in-memory SDK session and immediately scrub it from address/history, so no
  // subsequent URL, Referer or proxy log carries the bearer secret. A profile
  // NAME is metadata only and is never a credential.
  let sessionCapability = null;

  function bootstrapCapability() {
    let injected = "";
    try {
      const params = new URLSearchParams(window.location.search || "");
      injected = (params.get("assembly_token") || "").trim();
      if (injected && TOKEN_RE.test(injected)) {
        SDK.assemblyToken = injected;
        sessionCapability = { token: injected, profile: selectedProfile() };
      }
      if (params.has("assembly_token")) {
        params.delete("assembly_token");
        const query = params.toString();
        const path = (window.location.pathname || "").split("?")[0];
        if (window.history && window.history.replaceState) {
          window.history.replaceState(null, "", path + (query ? "?" + query : ""));
        }
      }
    } catch {}
    if (!sessionCapability) {
      const token = String(SDK.assemblyToken || (SDK.config && SDK.config.assemblyToken) || "").trim();
      if (TOKEN_RE.test(token)) sessionCapability = { token: token, profile: selectedProfile() };
    }
  }

  // Scrub on plugin load, not on timeline entry: tokens must never remain in
  // the address/history of any route, even the native dashboard home.
  bootstrapCapability();

  function assemblyCapability() {
    return sessionCapability;
  }

  function assemblyHeaders(capability, extra) {
    const headers = Object.assign({}, extra || {});
    if (capability && capability.token) headers[TOKEN_HEADER] = capability.token;
    if (capability && capability.profile) headers[PROFILE_HEADER] = capability.profile;
    return headers;
  }

  // The dashboard's own fetch carries the session credential: a header on a
  // loopback bind, the cookie behind a sign-in. A bare fetch() is refused (401)
  // on loopback, so it is only the fallback for hosts without the helper.
  function hostFetch(url, init) {
    if (typeof SDK.authedFetch === "function") return SDK.authedFetch(url, init);
    return fetch(url, Object.assign({ credentials: "same-origin" }, init));
  }

  // Media subresources cannot carry custom headers, so fetch the authorized
  // bytes with the same capability and expose them as a short-lived object URL.
  async function apiFetchBytes(path, capability) {
    const url = withProfile(API_BASE + path);
    const res = await hostFetch(url, { method: "GET", headers: assemblyHeaders(capability) });
    if (!res.ok) throw new Error("HTTP " + res.status);
    return res.blob();
  }

  async function apiFetch(path, opts) {
    const url = withProfile(API_BASE + path);
    const requestOpts = opts || {};
    if (requestOpts.assemblyCapability) {
      requestOpts.headers = assemblyHeaders(requestOpts.assemblyCapability, requestOpts.headers);
      delete requestOpts.assemblyCapability;
    }
    if (SDK.apiFetch) {
      return SDK.apiFetch(url, requestOpts);
    }
    const headers = Object.assign(
      {},
      requestOpts.headers || {},
      requestOpts.body ? { "Content-Type": "application/json" } : {}
    );
    const res = await hostFetch(url, {
      method: requestOpts.method || "GET",
      headers: headers,
      body: requestOpts.body ? JSON.stringify(requestOpts.body) : undefined,
    });
    if (!res.ok) {
      let msg = "HTTP " + res.status;
      try {
        const data = await res.json();
        if (data && data.detail) msg = String(data.detail);
      } catch {}
      throw new Error(msg);
    }
    return res.json();
  }

  function fmtBytes(n) {
    if (!Number.isFinite(n) || n <= 0) return "0 B";
    const units = ["B", "KB", "MB", "GB"];
    let i = 0;
    let v = n;
    while (v >= 1024 && i < units.length - 1) {
      v /= 1024;
      i += 1;
    }
    return (v < 10 && i > 0 ? v.toFixed(1) : Math.round(v)) + " " + units[i];
  }

  function fmtSeconds(s) {
    if (s === null || s === undefined || !Number.isFinite(Number(s))) return "";
    const total = Math.max(0, Number(s));
    const m = Math.floor(total / 60);
    const sec = Math.floor(total % 60);
    const tenths = Math.floor((total - Math.floor(total)) * 10);
    const base = String(m).padStart(2, "0") + ":" + String(sec).padStart(2, "0");
    return tenths ? base + "." + tenths : base;
  }

  // --- read-only timeline (assembly/v1) -----------------------------------
  // Pure helpers live at module scope so the timeline remains independent of
  // the native review surface and can be reasoned about without a browser.

  function timelineParams() {
    try {
      const params = new URLSearchParams(window.location.search || "");
      if ((params.get("panel") || "") !== "timeline") return null;
      const projectId = (params.get("project_id") || "").trim();
      const episodeId = (params.get("episode_id") || "").trim();
      const revisionId = (params.get("rev") || "").trim();
      if (!projectId || !episodeId || !revisionId) return null;
      return { projectId, episodeId, revisionId, capability: assemblyCapability() };
    } catch {
      return null;
    }
  }

  function assemblyPath(scope, tail) {
    return (
      tail +
      "?project_id=" + encodeURIComponent(scope.projectId) +
      "&episode_id=" + encodeURIComponent(scope.episodeId)
    );
  }

  // Exact per-rendition timing map: the greatest run.frame <= f wins; runs
  // never share a point. fps is presentation metadata, never a time source.
  function mapFrame(rendition, frame) {
    if (!rendition || !Number.isFinite(frame)) return null;
    const timescale = Number(rendition.timescale);
    const origin = Number(rendition.origin_ticks || 0);
    if (!Number.isFinite(timescale) || timescale <= 0 || !Number.isFinite(origin)) return null;
    let run = null;
    for (const candidate of rendition.runs || []) {
      const start = Number(candidate.frame);
      const pts = Number(candidate.pts);
      const step = Number(candidate.step);
      if (!Number.isFinite(start) || !Number.isFinite(pts) || !Number.isFinite(step) || step <= 0) continue;
      if (start <= frame && (!run || start > Number(run.frame))) run = { frame: start, pts: pts, step: step };
    }
    if (!run) return null;
    const ticks = run.pts + (frame - run.frame) * run.step;
    const seconds = (ticks - origin) / timescale;
    return Number.isFinite(seconds) ? seconds : null;
  }

  function timecode(seconds) {
    if (seconds === null || seconds === undefined || !Number.isFinite(Number(seconds))) return "--:--";
    const total = Math.max(0, Number(seconds));
    const m = Math.floor(total / 60);
    const s = Math.floor(total % 60);
    const tenth = Math.floor((total - Math.floor(total)) * 10 + 1e-6);
    return (
      String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0") + "." + String(tenth)
    );
  }

  function partTiming(part, rendition) {
    if (part.start === null || part.start === undefined) return { start: "--:--", end: "--:--" };
    return {
      start: timecode(mapFrame(rendition, part.start)),
      end: timecode(mapFrame(rendition, part.end)),
    };
  }

  function pinLabel(pin) {
    if (!pin) return "no pinned source";
    return (pin.video_id || "") + " · " + (pin.role || "") + " · " + (pin.revision || "");
  }

  function decisionBadge(decision, gate) {
    const labels = {
      approved: "Approved",
      feedback: gate ? "Changes requested" : "Feedback",
      published: "Published, not approved",
      episode_approved: "Episode approved",
    };
    const label = labels[decision] || (gate ? "Gate open" : "Needs review");
    if (Badge) {
      const variant = decision === "approved" ? "default" : decision === "feedback" ? "destructive" : "secondary";
      return e(Badge, { variant: variant, className: "hsr-badge", "data-decision": decision || "open" }, label);
    }
    return e("span", { className: "hsr-badge", "data-decision": decision || "open" }, label);
  }

  function reviewState(asset) {
    return asset.review_state || asset.latest_review || "open";
  }

  function isClosed(asset) {
    return ["published", "episode_approved"].includes(reviewState(asset));
  }

  // Closure belongs to the asset's latest revision only. An older revision
  // keeps its own verdict, and an unreviewed alternate is still open.
  function revisionState(asset, rev) {
    if (!rev) return "open";
    if (rev.is_latest !== false && asset && isClosed(asset) && rev.id === asset.latest_id) return reviewState(asset);
    const own = rev.review_state || rev.review;
    if (own === "approved" || own === "feedback") return own;
    return "open";
  }

  function gateFeedbackOpen(ep) {
    return ep.gate_feedback_open ?? ep.gate_decision === "feedback";
  }

  function releaseBadge(ep) {
    if (!ep.release) return null;
    const text = ep.release.date ? "Published " + ep.release.date : "Published";
    return Badge ? e(Badge, { variant: "default" }, text) : e("span", { style: { fontSize: 11, fontWeight: 600 } }, text);
  }

  // Status filter for the Projects grid: a late cut is new work, so it stays
  // in Open even when an earlier gate approval or release covered the rest.
  // This mirrors the Desktop filter so both surfaces agree.
  function episodeMatchesFilter(ep, filter) {
    if (filter === "all") return true;
    if (filter === "closed") return !!ep.closed_assets;
    if (filter === "open") return ep.unreviewed_assets > 0;
    if (filter === "feedback") return ep.feedback_assets > 0 || gateFeedbackOpen(ep);
    if (filter === "approved") return ep.gate_decision === "approved" || ep.approved_assets > 0;
    return true;
  }

  function ProgressBar(props) {
    const total = props.total || 0;
    if (!total) return null;
    const aPct = Math.round(((props.approved || 0) / total) * 100);
    const fPct = Math.round(((props.feedback || 0) / total) * 100);
    return e(
      "div",
      { style: { display: "flex", flexDirection: "column", gap: 4 } },
      e(
        "div",
        { className: "hsr-progress-track" },
        aPct > 0 ? e("div", { className: "hsr-progress-approved", style: { width: aPct + "%" } }) : null,
        fPct > 0 ? e("div", { className: "hsr-progress-feedback", style: { width: fPct + "%" } }) : null
      ),
      e(
        "div",
        { className: "hsr-meta-row" },
        e("span", null, (props.approved || 0) + "/" + total + " approved"),
        e("span", null, (props.feedback || 0) + " feedback · " + (props.open || 0) + " open" + (props.closed ? " · " + props.closed + " closed" : ""))
      )
    );
  }

  // Proportional strip of the parts a cut is made of.
  function CutStrip(props) {
    const strip = props.strip || [];
    if (strip.length < 2) return null;
    return e(
      "div",
      { className: "hsr-strip", "aria-hidden": true },
      strip.map((seg, i) =>
        e("i", { key: i, "data-kind": seg.kind, style: { flexGrow: Math.max(0.001, (seg.end_s || seg.start_s) - seg.start_s) } })
      )
    );
  }

  // Captions carry full checksums; ten characters identify one just as well.
  function shortHashes(text) {
    return String(text || "").replace(/\b[0-9a-f]{40,64}\b/gi, (hash) => hash.slice(0, 10) + "…");
  }

  const needsHeader = () => typeof SDK.authedFetch === "function" && !window.__HERMES_AUTH_REQUIRED__;

  // Behind a sign-in the cookie authorizes a media element, which then streams.
  // On loopback the credential is a header no media element can send, so the
  // bytes are fetched and held as a blob; a large file waits for a click first.
  const AUTO_LOAD_BYTES = 64 * 1024 * 1024;
  const POLL_MS = 60000;
  function useMediaUrl(rev) {
    const [state, setState] = useState({ key: null, url: null, error: "" });
    const [allowed, setAllowed] = useState([]); // the large files that were asked for
    const key = rev ? fileKey(rev) : null;
    const waiting = Boolean(rev) && needsHeader() && !allowed.includes(key) && (rev.size || 0) > AUTO_LOAD_BYTES;
    useEffect(() => {
      if (!rev || waiting) return undefined;
      const base = window.__HERMES_BASE_PATH__ || "";
      const path = mediaPath(rev);
      if (!needsHeader()) {
        setState({ key: key, url: base + path, error: "" });
        return undefined;
      }
      let live = true;
      let blobUrl = null;
      const abort = typeof AbortController === "undefined" ? null : new AbortController();
      (async () => {
        try {
          const res = await hostFetch(path, abort ? { signal: abort.signal } : undefined);
          if (!res.ok) throw new Error("HTTP " + res.status);
          const blob = await res.blob();
          if (!live) return;
          blobUrl = URL.createObjectURL(blob);
          setState({ key: key, url: blobUrl, error: "" });
        } catch (err) {
          if (live) setState({ key: key, url: null, error: String((err && err.message) || err) });
        }
      })();
      return () => {
        live = false;
        if (abort) abort.abort();
        if (blobUrl) URL.revokeObjectURL(blobUrl);
      };
    }, [key, waiting]);
    const own = state.key === key ? state : { url: null, error: "" };
    return { url: own.url, error: own.error, load: waiting ? () => setAllowed((keys) => keys.concat(key)) : null };
  }

  // One revision as one file on disk. Date and size (the version) can survive a
  // file being replaced; the fingerprint of its content does not.
  const fileKey = (rev) => (rev ? rev.id + ":" + (rev.version || "") + ":" + (rev.fingerprint || "") : "");
  const mediaPath = (rev) => withProfile(API_BASE + "/media/" + encodeURIComponent(rev.id) + "?rev=" + encodeURIComponent(rev.version || "") + "&file=" + encodeURIComponent(rev.fingerprint || ""));

  const NO_DRAFT = { note: "", stamp: null };
  // Never later than the moment itself, so a stamp cannot slip into the next part.
  const stampOf = (seconds) => Math.floor(seconds * 1000 + 0.01) / 1000;

  // Unsaved text and its time stamp, kept with the file (or episode) they are
  // about. Outside the page, so a draft is still there after visiting another tab.
  let drafts = {};
  function useDraft(key) {
    const redraw = useState(0)[1];
    const open = useRef(key);
    open.current = key;
    const put = (at, draft) => {
      const next = Object.assign({}, drafts);
      if (draft && (draft.note || draft.stamp !== null)) next[at] = draft;
      else delete next[at];
      drafts = next;
      redraw((n) => n + 1);
    };
    const edit = (change) => put(key, Object.assign({}, drafts[key] || NO_DRAFT, change));
    return Object.assign({}, drafts[key] || NO_DRAFT, {
      key: key,
      isOpen: (at) => open.current === at,
      setNote: (note) => edit({ note: note }),
      setStamp: (stamp) => edit({ stamp: stamp }),
      // A save clears only the draft it sent, not what was typed since.
      saved: (at, sent) => {
        const now = drafts[at];
        if (now && now.note.trim() === sent.note && now.stamp === sent.stamp) put(at, null);
      },
      // The words may still apply to the file that took this one's place; the moment does not.
      carryTo: (to) => {
        const draft = drafts[key];
        put(key, null);
        if (draft && draft.note) put(to, { note: draft.note, stamp: null });
      },
    });
  }

  function MediaStage(props) {
    const rev = props.rev;
    const media = useMediaUrl(rev);
    if (!media.url) {
      return e(
        "div",
        { className: "hsr-media-stage hsr-media-wait" },
        media.load
          ? e("button", { type: "button", className: "hsr-tl-btn", onClick: media.load }, "Load " + rev.media_type + " (" + fmtBytes(rev.size) + ")")
          : media.error ? "Could not load this file: " + media.error : "Loading media…"
      );
    }
    const common = { key: fileKey(rev), ref: props.mediaRef, src: media.url, controls: true, preload: "metadata", onTimeUpdate: props.onTime, onSeeked: props.onTime };
    return e(
      "div",
      { className: "hsr-media-stage", "data-media": rev.media_type },
      rev.media_type === "video"
        ? e("video", Object.assign(common, { playsInline: !(isPhone() && !document.documentElement.requestFullscreen), onPlay: playFullscreen, onLoadedMetadata: (ev) => { lockLandscapeIfWide(ev.currentTarget); if (props.onReady) props.onReady(ev); } }))
        : rev.media_type === "audio"
          ? e("audio", Object.assign(common, { onLoadedMetadata: props.onReady }))
          : e("img", { src: media.url, alt: rev.title || rev.filename })
    );
  }

  // Behind a sign-in the browser downloads the link itself; on loopback the bytes are fetched first.
  async function saveFile(rev) {
    const path = mediaPath(rev);
    const link = document.createElement("a");
    link.download = rev.filename;
    if (!needsHeader()) {
      link.href = (window.__HERMES_BASE_PATH__ || "") + path + "&download=1";
      link.click();
      return;
    }
    const res = await hostFetch(path);
    if (!res.ok) throw new Error("Download failed: HTTP " + res.status);
    link.href = URL.createObjectURL(await res.blob());
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60000);
  }

  // For a file that was asked for with a Play button.
  const startPlaying = (ev) => {
    const started = ev.currentTarget.play && ev.currentTarget.play();
    if (started && started.catch) started.catch(() => {}); // refused: its own controls are there
  };

  // The episode's cut on a time axis: parts, their own clips, and the notes pinned to it.
  function EpisodeTimeline(props) {
    const [data, setData] = useState(null);
    const [offer, setOffer] = useState(null); // a newer file: { label, action, video?, view? }
    const [time, setTime] = useState(0);
    const [length, setLength] = useState(0); // as the player measured it
    const [clip, setClip] = useState(null);
    const mediaRef = useRef(null);
    const pendingSeek = useRef(null);
    const scope = props.projectId + "/" + props.episodeId;
    const shown = useRef(null);
    const turn = useRef(0); // moves on with every switch, so an answer asked for before one is dropped
    const lastClipTime = useRef(null);
    const [slotEnded, setSlotEnded] = useState(false);
    const cutKey = (view) => (view && view.cut ? fileKey({ id: view.cut.video_id, version: view.cut.version, fingerprint: view.cut.fingerprint }) : "");

    const read = (video) => apiFetch(
      "/timeline?project=" + encodeURIComponent(props.projectId) + "&episode=" + encodeURIComponent(props.episodeId) +
      (video ? "&video=" + encodeURIComponent(video) : "")
    );
    const show = (view) => {
      const before = shown.current;
      const next = Object.assign({}, view, { scope: scope });
      shown.current = next;
      setData(next);
      const main = next.main;
      setOffer(main && next.cut && main.video_id !== next.cut.video_id
        ? { label: main.title + " " + main.revision + " is the current cut.", action: "Open " + main.revision, video: main.video_id }
        : null);
      if (before && before.scope === scope && cutKey(before) === cutKey(next)) return;
      turn.current += 1;
      setClip(null);
      setTime(0);
      setLength(0);
      pendingSeek.current = null;
    };
    const accept = () => {
      turn.current += 1;
      if (offer.view) return show(offer.view);
      const mine = turn.current;
      read(offer.video).then((view) => { if (turn.current === mine) show(view); }).catch(() => {});
    };

    // The player stays on the file it opened. Another one is offered, never swapped in.
    useEffect(() => {
      let mounted = true;
      const mine = turn.current;
      const current = () => mounted && turn.current === mine;
      const heldView = shown.current && shown.current.scope === scope ? shown.current : null;
      const held = heldView && heldView.cut;
      read(held && held.video_id)
        .then((view) => {
          if (!current()) return;
          if (held && view.cut && cutKey(view) !== cutKey(heldView)) {
            setOffer({ label: held.revision + " was replaced on disk.", action: "Load the new file", view: view });
          } else show(view);
        })
        .catch(async () => {
          if (!current()) return;
          if (!held) { if (!shown.current || shown.current.scope !== scope) show({ parts: [] }); return; }
          // A failed refresh keeps the player that is on screen. If the revision itself is gone, say so.
          try {
            const view = await read();
            if (current() && view.cut && view.cut.video_id !== held.video_id) {
              setOffer({ label: held.revision + " is no longer in the library.", action: "Open " + view.cut.revision, view: view });
            }
          } catch { /* the next refresh tries again */ }
        });
      return () => { mounted = false; };
    }, [scope, props.refreshKey]);
    // Another episode: whatever was asked for this one is no longer wanted.
    useEffect(() => () => { turn.current += 1; }, [scope]);

    if (!data || data.scope !== scope || !data.cut) return null;
    const total = data.duration_s || length;
    const pct = (t) => Math.min(100, Math.max(0, (t / total) * 100)) + "%";
    const parts = data.parts || [];
    const endOf = (part) => (part.end_s === null || part.end_s === undefined ? total : part.end_s);
    const current = parts.find((part) => time >= part.start_s && time < endOf(part)) || null;
    const seek = (t) => {
      setTime(t);
      setClip(null);
      if (mediaRef.current) {
        mediaRef.current.currentTime = t;
      } else {
        pendingSeek.current = t;
      }
    };
    const playClip = (part) => {
      if (mediaRef.current) mediaRef.current.pause();
      lastClipTime.current = null;
      setSlotEnded(false);
      setClip(part);
    };
    // The cut leaves a clip at the end of its slot, so playback stops there. Playing on shows the rest.
    const onClipTime = (ev) => {
      const el = ev.currentTarget;
      const slot = endOf(clip) - clip.start_s;
      const last = lastClipTime.current;
      lastClipTime.current = el.currentTime;
      if (el.currentTime < slot) return setSlotEnded(false);
      if (el.paused || el.duration <= slot + 0.2) return;
      const reached = last !== null && last < slot && el.currentTime - last < 1;
      if (reached) el.pause();
      setSlotEnded(reached);
    };
    const onTime = (ev) => { if (!clip) setTime(ev.currentTarget.currentTime); };
    const onReady = (ev) => {
      const measured = ev.currentTarget.duration;
      setLength(Number.isFinite(measured) && measured > 0 ? measured : 0);
      if (pendingSeek.current !== null) {
        ev.currentTarget.currentTime = pendingSeek.current;
        pendingSeek.current = null;
      }
    };
    const cutRev = { id: data.cut.video_id, version: data.cut.version, fingerprint: data.cut.fingerprint, media_type: data.cut.media_type, size: data.cut.size, filename: data.cut.filename };
    const clipRev = clip ? clip.clip.revisions.find((rev) => rev.is_latest) || clip.clip.revisions[0] : null;

    return e(
      "section",
      { className: "hsr-panel hsr-cut", "aria-label": "Timeline" },
      e(
        "div",
        { className: "hsr-meta-row" },
        e("strong", null, clip ? clip.label + " · " + clip.clip.title : data.cut.asset_title + " · " + data.cut.revision),
        clip
          ? e("button", { type: "button", className: "hsr-link", onClick: () => seek(clip.start_s) }, "Back to the cut")
          : e("span", { className: "hsr-num" }, fmtSeconds(Math.floor(time)) + (total ? " / " + fmtSeconds(Math.floor(total)) : ""))
      ),
      offer
        ? e("div", { className: "hsr-meta-row", role: "status" }, e("span", null, offer.label), e("button", { type: "button", className: "hsr-link", onClick: accept }, offer.action))
        : null,
      // The cut stays loaded behind a clip: it can be hundreds of megabytes.
      e("div", { hidden: Boolean(clip) }, e(MediaStage, { rev: cutRev, mediaRef: mediaRef, onTime: onTime, onReady: onReady })),
      clipRev ? e(MediaStage, { rev: clipRev, onReady: startPlaying, onTime: onClipTime }) : null,
      clip && slotEnded ? e("div", { className: "hsr-meta-row", role: "status" }, "The cut leaves this clip here. Play on for the rest.") : null,
      // Without a length there is no axis to draw on; the player supplies one once it loads.
      total ? e(
        "div",
        { className: "hsr-cut-lanes" },
        e(
          "div",
          { className: "hsr-cut-lane" },
          parts.map((part) =>
            e(
              "button",
              {
                key: part.id,
                type: "button",
                className: "hsr-cut-part",
                "data-kind": part.kind,
                "aria-current": current === part ? "true" : undefined,
                style: { left: pct(part.start_s), width: pct(endOf(part) - part.start_s) },
                title: part.label + " · " + part.title + " · " + fmtSeconds(part.start_s),
                "aria-label": "Go to " + part.label + " " + part.title + " at " + fmtSeconds(part.start_s),
                onClick: () => seek(part.start_s),
              },
              (endOf(part) - part.start_s) / total > 0.03 ? part.label : null
            )
          )
        ),
        e(
          "div",
          { className: "hsr-cut-lane hsr-cut-notes" },
          (data.notes || [])
            .filter((item) => item.on_cut && item.time_s !== null)
            .map((item) =>
              e("button", {
                key: item.id,
                type: "button",
                className: "hsr-cut-note",
                "data-decision": item.decision,
                style: { left: pct(item.time_s) },
                title: fmtSeconds(item.time_s) + " · " + (item.note || item.decision),
                "aria-label": "Note at " + fmtSeconds(item.time_s) + ": " + (item.note || item.decision),
                onClick: () => seek(item.time_s),
              })
            )
        ),
        e("b", { className: "hsr-cut-head", style: { left: pct(clip ? clip.start_s : time) } })
      ) : null,
      current && !clip
        ? e(
            "div",
            { className: "hsr-meta-row" },
            e("span", null, current.label + " · " + current.title),
            current.clip
              ? e("button", { type: "button", className: "hsr-link", onClick: () => playClip(current) }, "Play clip " + current.clip.latest_revision)
              : e("span", null, "no clip yet")
          )
        : null
    );
  }

  // Self-contained read-only timeline. It never calls snapshot, sync-kanban,
  // review writes, uploads or any POST; deep-link entry fetches only the pinned
  // assembly view (and its immutable revision history for the diff panel).
  function AssemblyTimelinePage(props) {
    const scope = props.scope;
    const [doc, setDoc] = useState(null);
    const [history, setHistory] = useState([]);
    const [diff, setDiff] = useState(null);
    const [error, setError] = useState("");
    const [loading, setLoading] = useState(true);
    const [cursor, setCursor] = useState(0);
    const [inspected, setInspected] = useState(null);
    const [previewFrame, setPreviewFrame] = useState(null);
    const [mediaUrl, setMediaUrl] = useState(null);
    const [revisionOverride, setRevisionOverride] = useState(null);
    const requestSeq = useRef(0);
    const mediaRef = useRef(null);
    const mediaUrlRef = useRef(null);
    const frameRef = useRef(null);
    const capability = scope.capability;

    const revision = revisionOverride || scope.revisionId;

    // A deep-link revision change while mounted must win over an older
    // in-place history selection; otherwise a stale override shadows it.
    useEffect(() => {
      setRevisionOverride(null);
    }, [scope.revisionId]);

    // A blob URL must never outlive the component, even when a revision list
    // is still mounted while its detail pane is replaced.
    useEffect(() => {
      return () => {
        if (mediaUrlRef.current) {
          try { URL.revokeObjectURL(mediaUrlRef.current); } catch {}
          mediaUrlRef.current = null;
        }
      };
    }, []);

    useEffect(() => {
      if (!capability) {
        setDoc(null);
        setError("Host assembly capability is required.");
        setLoading(false);
        return () => {};
      }
      const seq = ++requestSeq.current;
      let live = true;
      setLoading(true);
      setError("");
      Promise.all([
        apiFetch(assemblyPath(scope, "/assemblies/" + encodeURIComponent(revision)), { assemblyCapability: capability }),
        apiFetch(assemblyPath(scope, "/assemblies"), { assemblyCapability: capability }).catch(() => ({ items: [] })),
      ]).then(([view, list]) => {
        // A newer deep-link/draft request supersedes this response: the old
        // cut can never repaint after the newer draft arrives.
        if (!live || seq !== requestSeq.current) return;
        setDoc(view);
        setHistory(Array.isArray(list && list.items) ? list.items : []);
        setCursor(0);
        setInspected(null);
        setPreviewFrame(null);
      }).catch((err) => {
        if (!live || seq !== requestSeq.current) return;
        setDoc(null);
        setError(String((err && err.message) || err || "Timeline unavailable"));
      }).finally(() => {
        if (live && seq === requestSeq.current) setLoading(false);
      });
      return () => { live = false; };
    }, [scope.projectId, scope.episodeId, revision, capability && capability.token, capability && capability.profile]);

    const parts = (doc && Array.isArray(doc.parts)) ? doc.parts : [];
    const rendition = doc ? doc.review : null;
    const active = parts[Math.min(cursor, Math.max(0, parts.length - 1))] || null;
    const timing = active ? partTiming(active, rendition) : { start: "--:--", end: "--:--" };

    useEffect(() => {
      const frame = active && active.start !== null ? active.start : null;
      frameRef.current = frame;
      setPreviewFrame(frame);
    }, [active && active.id, revision]);

    function go(delta) {
      if (!parts.length) return;
      setCursor((c) => (c + delta + parts.length) % parts.length);
    }

    function onCardKey(ev, index) {
      const key = ev && ev.key;
      if (key === "ArrowRight" || key === "ArrowDown") {
        ev.preventDefault && ev.preventDefault();
        setCursor(Math.min(index + 1, parts.length - 1));
      } else if (key === "ArrowLeft" || key === "ArrowUp") {
        ev.preventDefault && ev.preventDefault();
        setCursor(Math.max(index - 1, 0));
      } else if (key === "Enter" || key === " ") {
        ev.preventDefault && ev.preventDefault();
        setInspected(null);
      }
    }

    function seek(delta) {
      // Compute the target once and use it for both the label and the player:
      // reading the render-time `previewFrame` here seeks one frame behind.
      const base = Number.isFinite(frameRef.current) ? frameRef.current : 0;
      const next = Math.max(0, base + delta);
      frameRef.current = next;
      setPreviewFrame(next);
      if (mediaRef.current && Number.isFinite(mediaRef.current.currentTime)) {
        const seconds = mapFrame(rendition, next);
        if (seconds !== null) mediaRef.current.currentTime = seconds;
      }
    }

    function openDiff(baseId) {
      if (!baseId) return;
      apiFetch(assemblyPath(scope, "/assemblies/" + encodeURIComponent(revision) + "/diff") + "&base=" + encodeURIComponent(baseId), { assemblyCapability: capability })
        .then(setDiff)
        .catch(() => setDiff(null));
    }

    // Authorized preview: bytes are fetched with the capability header and
    // played from a blob URL. A native <video src> cannot carry that header.
    useEffect(() => {
      if (mediaUrlRef.current) {
        try { URL.revokeObjectURL(mediaUrlRef.current); } catch {}
        mediaUrlRef.current = null;
      }
      setMediaUrl(null);
      if (typeof URL.createObjectURL !== "function") return () => {};
      if (!capability || !doc || !doc.review || !active || !active.source) return () => {};
      let live = true;
      const path =
        "/assemblies/" + encodeURIComponent(revision) +
        "/media/" + encodeURIComponent(active.source.video_id) +
        "?project_id=" + encodeURIComponent(scope.projectId) +
        "&episode_id=" + encodeURIComponent(scope.episodeId) +
        "&rev=" + encodeURIComponent(active.source.revision || "");
      apiFetchBytes(path, capability).then((blob) => {
        if (!live || typeof URL.createObjectURL !== "function") return;
        const url = URL.createObjectURL(blob);
        mediaUrlRef.current = url;
        setMediaUrl(url);
      }).catch(() => { if (live) setMediaUrl(null); });
      return () => {
        live = false;
        if (mediaUrlRef.current) {
          try { URL.revokeObjectURL(mediaUrlRef.current); } catch {}
          mediaUrlRef.current = null;
        }
      };
    }, [capability && capability.token, capability && capability.profile, revision, active && active.id, active && active.source && active.source.video_id]);

    function stateLabel() {
      const state = doc ? doc.state : "error";
      if (state === "draft") return "Draft — no build receipt";
      if (state === "partial") return "Partial — build follows a parent revision";
      if (state === "built") return "Built — pinned render";
      return "No assembly";
    }

    return e(
      "div",
      { className: "hsr-root hsr-tl-root" },
      e(
        "div",
        { className: "hsr-toolbar" },
        e(
          "div",
          { className: "hsr-toolbar-group" },
          e("button", {
            type: "button",
            className: "hsr-tl-btn",
            onClick: () => { if (window.history && window.history.back) window.history.back(); },
          }, "← Back"),
          e("strong", null, "Timeline · " + scope.projectId + " / " + scope.episodeId),
          e("span", { className: "hsr-tl-state" }, stateLabel())
        ),
        e(
          "div",
          { className: "hsr-toolbar-group" },
          e("button", { type: "button", className: "hsr-tl-btn", disabled: !parts.length, onClick: () => go(-1) }, "← Previous"),
          e("button", { type: "button", className: "hsr-tl-btn", disabled: !parts.length, onClick: () => go(1) }, "Next →")
        )
      ),
      loading && !doc
        ? e("div", { className: "hsr-panel" }, "Loading timeline…")
        : null,
      error
        ? e("div", { className: "hsr-panel hsr-tl-error", role: "status" }, "Timeline unavailable: " + error)
        : null,
      doc && !parts.length
        ? e("div", { className: "hsr-panel hsr-tl-empty", role: "status" }, "Empty timeline — this pinned revision has no placements yet.")
        : null,
      doc && parts.length
        ? e(
            React.Fragment,
            null,
            e(
              "div",
              { className: "hsr-viewer-grid" },
              e(
                "div",
                { style: { display: "flex", flexDirection: "column", gap: 12 } },
                e(
                  "div",
                  { className: "hsr-tl-media-well hsr-tl-preview" },
                  mediaUrl
                    ? e("video", {
                        key: revision + ":" + active.id,
                        ref: mediaRef,
                        className: "hsr-tl-video",
                        onPlay: playFullscreen,
                        onLoadedMetadata: (ev) => lockLandscapeIfWide(ev.currentTarget),
                        src: mediaUrl,
                        controls: true,
                        playsInline: !(isPhone() && !document.documentElement.requestFullscreen),
                        preload: "metadata",
                      })
                    : e(
                        "div",
                        { className: "hsr-tl-fallback", role: "status" },
                        "Bounded excerpt preview — " +
                        (active && active.status === "excerpt"
                          ? "this placement is assembled from a recipe, not a source clip."
                          : "no source clip is available for this " + (doc.state || "revision") + " revision.")
                      )
                ),
                active && active.status === "excerpt"
                  ? e("div", { className: "hsr-tl-preview-note", role: "status" },
                      "Bounded excerpt preview — assembled from a recipe, not a source clip.")
                  : null,
                e(
                  "div",
                  { className: "hsr-panel hsr-tl-seek" },
                  e("span", { className: "hsr-tl-mono" }, "Seek " + timecode(mapFrame(rendition, previewFrame))),
                  e("button", { type: "button", className: "hsr-tl-btn", onClick: () => seek(-1) }, "−1 frame"),
                  e("button", { type: "button", className: "hsr-tl-btn", onClick: () => seek(1) }, "+1 frame")
                )
              ),
              e(
                "div",
                { className: "hsr-panel hsr-tl-detail", role: "region", "aria-label": "Selected rendition" },
                e("strong", null, active ? active.title : "No selection"),
                e("div", { className: "hsr-meta-row" }, e("span", null, "Selected cut"), e("span", { className: "hsr-tl-mono" }, timing.start + " → " + timing.end)),
                rendition && rendition.media
                  ? e("div", { className: "hsr-tl-source" }, "Pinned rendition · " + pinLabel(rendition.media) + " · rev " + (rendition.media.revision || ""))
                  : null,
                active && active.source
                  ? e("div", { className: "hsr-tl-source" }, "Pinned source · " + pinLabel(active.source))
                  : e("div", { className: "hsr-tl-source" }, "Pinned source · recipe / no source clip"),
                e("div", { className: "hsr-meta-row" },
                  e("span", null, "Keyframe role: " + ((active && active.keyframes[0] && active.keyframes[0].role) || "none")),
                  e("span", null, "Status: " + (active ? active.status : "—"))
                ),
                active && active.producers.length
                  ? e("div", { className: "hsr-tl-producers" }, "Producers: " + active.producers.map((p) => p.board + "/" + p.card).join(", "))
                  : null,
                e(
                  "div",
                  { className: "hsr-tl-alternates" },
                  e("strong", { style: { fontSize: 12 } }, "Inspect alternates (does not change selected take)"),
                  (active && active.keyframes.length
                    ? active.keyframes
                    : [{ role: "sample", take_id: active && active.selected, image: null, offset: null }]
                  ).map((kf, i) =>
                    e("button", {
                      key: (kf.take_id || "alt") + ":" + i,
                      type: "button",
                      className: "hsr-tl-btn hsr-tl-alt",
                      "aria-pressed": inspected === i,
                      onClick: () => setInspected(inspected === i ? null : i),
                    }, "inspect " + (kf.take_id || "alternate") + " · " + kf.role)
                  )
                ),
                inspected !== null
                  ? e("div", { className: "hsr-tl-inspection", role: "status" }, "Inspecting alternate only; selected take remains " + (active.selected || "unset") + ".")
                  : null
              )
            ),
            e(
              "div",
              { className: "hsr-panel hsr-tl-history" },
              e("strong", { style: { fontSize: 13 } }, "Revision history / diff"),
              e(
                "div",
                { className: "hsr-toolbar-group" },
                history.map((item) =>
                  e("button", {
                    key: item.revision_id,
                    type: "button",
                    className: "hsr-tl-btn hsr-tl-rev",
                    "aria-pressed": item.revision_id === revision,
                    onClick: () => {
                      if (item.revision_id === revision) return;
                      // Switch in place: no document reload, no capability in a
                      // URL, no new history entry carrying the pinned revision.
                      setRevisionOverride(item.revision_id);
                      setDiff(null);
                      try {
                        const params = new URLSearchParams(window.location.search || "");
                        params.set("rev", item.revision_id);
                        params.delete("assembly_token");
                        const path = (window.location.pathname || "").split("?")[0];
                        if (window.history && window.history.replaceState) {
                          window.history.replaceState(null, "", path + "?" + params.toString());
                        }
                      } catch {}
                    },
                  }, item.revision_id + " · " + item.state)
                )
              ),
              history.length > 1
                ? e("button", {
                    type: "button",
                    className: "hsr-tl-btn",
                    onClick: () => {
                      const other = history.find((i) => i.revision_id !== revision);
                      if (other) openDiff(other.revision_id);
                    },
                  }, "Diff vs previous")
                : null,
              diff
                ? e("pre", { className: "hsr-tl-mono hsr-tl-diff" }, JSON.stringify(diff, null, 2))
                : null
            ),
            e(
              "div",
              { className: "hsr-tl-strip", role: "list" },
              parts.map((part, index) => {
                const t = partTiming(part, rendition);
                return e("button", {
                  key: part.id + ":" + index,
                  type: "button",
                  role: "listitem",
                  tabIndex: 0,
                  className: "hsr-tl-card" + (index === cursor ? " hsr-tl-selected" : ""),
                  "aria-current": index === cursor ? "true" : undefined,
                  onClick: () => setCursor(index),
                  onKeyDown: (ev) => onCardKey(ev, index),
                },
                  e("span", { className: "hsr-tl-mono" }, t.start + "–" + t.end),
                  e("span", { className: "hsr-tl-title" }, part.title),
                  e("span", { className: "hsr-tl-kind" }, part.kind + " · " + (part.status === "excerpt" ? "bounded excerpt" : "cut"))
                );
              })
            )
          )
        : null
    );
  }

  const isPhone = () =>
    Boolean(window.matchMedia && window.matchMedia("(pointer: coarse)").matches) &&
    Math.min(window.screen.width, window.screen.height) <= 600;

  // Lock only once fullscreen is on; onLoadedMetadata retries it when the
  // size was not known yet when fullscreen started. Real WebKit/iOS Safari
  // behaviour is UNTESTED — no WebKit runner is available in CI; the
  // webkitEnterFullscreen path is exercised only against stubs.
  function lockLandscapeIfWide(video) {
    // Only the video that currently owns fullscreen may lock: inline play,
    // non-phone layouts, and a different video's fullscreen must not.
    if (isPhone() && video && document.fullscreenElement === video && video.videoWidth > video.videoHeight && window.screen.orientation && window.screen.orientation.lock) {
      try { const p = window.screen.orientation.lock("landscape"); if (p && p.catch) p.catch(() => {}); } catch {}
    }
  }

  // Phones play video fullscreen; iPhone Safari only offers the webkit video call.
  function playFullscreen(ev) {
    const video = ev.currentTarget;
    if (!isPhone() || document.fullscreenElement) return;
    try {
      if (video.requestFullscreen) {
        Promise.resolve(video.requestFullscreen())
          .then(() => lockLandscapeIfWide(video))
          .catch(() => {});
      } else if (video.webkitEnterFullscreen) {
        video.webkitEnterFullscreen();
      }
    } catch {
      // refused (no user gesture or no metadata yet): keep playing inline
    }
  }

  function ScreeningRoomDashboardPage() {
    const [snap, setSnap] = useState(null);
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState("");
    const [view, setView] = useState("projects");
    const [query, setQuery] = useState("");
    const [statusFilter, setStatusFilter] = useState("all");
    const [selectedProject, setSelectedProject] = useState(null);
    const [selectedEpisode, setSelectedEpisode] = useState(null);
    const [selectedAssetId, setSelectedAssetId] = useState(null);
    const [selectedVideoId, setSelectedVideoId] = useState(null);
    const [reviews, setReviews] = useState([]);
    const [reviewer, setReviewer] = useState("owner");
    const [saving, setSaving] = useState(false);
    // Pending work is tracked by operation, not by the draft on screen:
    // leaving the form while a save runs must still release the flag.
    const pendingOps = useRef(new Set());
    const opSeqRef = useRef(0);
    const beginOp = () => { const id = ++opSeqRef.current; pendingOps.current.add(id); setSaving(true); return id; };
    const endOp = (id) => { pendingOps.current.delete(id); setSaving(pendingOps.current.size > 0); };
    const [formErr, setFormErr] = useState("");
    const [refreshKey, setRefreshKey] = useState(0);
    const mediaRef = useRef(null);
    const reviewerTouched = useRef(false);
    const reviewsFor = useRef(null);
    const pendingJump = useRef(null); // { key, time }: a history stamp on a file still loading
    const activeAssetRef = useRef(null);
    // The file the review form is about: { id, file }.
    const [subject, setSubject] = useState(null);

    // Stable on purpose: depending on the reviewer re-read the whole library on every keystroke.
    // Quiet: a refresh nobody asked for neither clears an error on screen nor reports its own.
    const loadSnapshot = useCallback(async (mode) => {
      const quiet = mode === "quiet";
      if (!quiet) {
        setLoading(true);
        setError("");
      }
      try {
        const data = await apiFetch("/snapshot");
        setSnap(data);
        setRefreshKey((n) => n + 1);
        if (data && data.config && data.config.default_reviewer && !reviewerTouched.current) {
          setReviewer(data.config.default_reviewer);
        }
      } catch (err) {
        if (!quiet) setError(String((err && err.message) || err || "Failed to load Screening Room"));
      } finally {
        if (!quiet) setLoading(false);
      }
    }, []);

    useEffect(() => {
      loadSnapshot();
    }, [loadSnapshot]);

    // The agent tools publish from another process, which cannot reach the socket below.
    useEffect(() => {
      const timer = setInterval(() => { if (!document.hidden) loadSnapshot("quiet"); }, POLL_MS);
      return () => clearInterval(timer);
    }, [loadSnapshot]);

    // Reviews and syncs made through this backend arrive at once on the plugin's socket.
    useEffect(() => {
      if (typeof SDK.buildWsUrl !== "function" || typeof WebSocket === "undefined") return undefined;
      let socket = null;
      let retry = null;
      let settle = null;
      let closed = false;
      let dropped = false;
      const connect = async () => {
        try {
          const url = await SDK.buildWsUrl(API_BASE + "/events");
          if (closed) return;
          socket = new WebSocket(url);
          // One refresh per burst, however long the burst lasts.
          const refreshSoon = () => {
            if (settle !== null) return;
            settle = setTimeout(() => { settle = null; loadSnapshot("quiet"); }, 400);
          };
          socket.onmessage = refreshSoon;
          socket.onopen = () => { if (dropped) refreshSoon(); }; // catch up on what was missed
          socket.onclose = () => {
            dropped = true;
            if (!closed) retry = setTimeout(connect, 10000);
          };
        } catch {
          if (!closed) retry = setTimeout(connect, 30000);
        }
      };
      connect();
      return () => {
        closed = true;
        clearTimeout(retry);
        clearTimeout(settle);
        if (socket) socket.close();
      };
    }, [loadSnapshot]);

    const editReviewer = (ev) => {
      reviewerTouched.current = true;
      setReviewer(ev.target.value);
    };

    const episodes = (snap && snap.episodes) || [];
    const projects = (snap && snap.projects) || [];
    const allAssets = (snap && snap.assets) || [];

    const activeEpisode = useMemo(() => {
      if (!selectedEpisode) return null;
      return (
        episodes.find(
          (ep) => ep.episode_id === selectedEpisode && (!selectedProject || ep.project_id === selectedProject)
        ) || null
      );
    }, [episodes, selectedProject, selectedEpisode]);

    const activeAsset = useMemo(() => {
      if (!selectedAssetId) return null;
      if (activeEpisode) {
        const hit = (activeEpisode.assets || []).find((a) => a.asset_id === selectedAssetId);
        if (hit) return hit;
      }
      return allAssets.find((a) => a.asset_id === selectedAssetId) || null;
    }, [activeEpisode, allAssets, selectedAssetId]);
    activeAssetRef.current = activeAsset;

    const activeRev = useMemo(() => {
      if (!activeAsset) return null;
      const revs = activeAsset.revisions || [];
      if (selectedVideoId) {
        const hit = revs.find((r) => r.id === selectedVideoId);
        if (hit) return hit;
      }
      return revs[0] || null;
    }, [activeAsset, selectedVideoId]);

    const reviewsSeq = useRef(0);
    const wantedFor = (asset) => asset ? asset.asset_id + "|" + (asset.revisions || []).map((r) => r.id).join(",") : null;
    const loadReviews = useCallback(async (asset) => {
      const seq = ++reviewsSeq.current;
      const wanted = wantedFor(asset);
      if (reviewsFor.current !== wanted) setReviews([]);
      reviewsFor.current = wanted;
      if (!asset || !asset.revisions || !asset.revisions.length) {
        if (seq === reviewsSeq.current) setReviews([]);
        return;
      }
      const ids = asset.revisions.map((r) => r.id).join(",");
      try {
        const rows = await apiFetch("/reviews?videos=" + encodeURIComponent(ids) + "&limit=100");
        // Superseded by a newer request (even for the same revision list):
        // only the latest request identity may apply its answer.
        if (seq === reviewsSeq.current && reviewsFor.current === wanted) setReviews(Array.isArray(rows) ? rows : []);
      } catch {}
    }, []);

    useEffect(() => {
      if (activeAsset) loadReviews(activeAsset);
    }, [activeAsset, loadReviews]);

    const revKey = fileKey(activeRev);
    const draft = useDraft(
      activeRev ? (subject && subject.id === activeRev.id ? subject.file : revKey)
        : activeEpisode ? "episode:" + activeEpisode.project_id + "/" + activeEpisode.episode_id : ""
    );
    const note = draft.note;
    const setNote = draft.setNote;
    const stampedTime = draft.stamp;
    useEffect(() => setFormErr(""), [draft.key]);

    useEffect(() => {
      if (!activeRev || (subject && subject.id === activeRev.id)) return;
      setSubject({ id: activeRev.id, file: revKey });
    }, [activeRev, subject]);
    // The same revision was overwritten on disk since it was opened.
    const replaced = Boolean(activeRev && subject && subject.id === activeRev.id && subject.file !== revKey);

    // A stamp is a moment in the file it was made on, not in whichever revision is open.
    const reviewedRev = (row) => ((activeAsset && activeAsset.revisions) || []).find((rev) => rev.id === row.video_id && rev.version === row.version) || null;
    const playFrom = (el, seconds) => {
      el.currentTime = seconds;
      startPlaying({ currentTarget: el });
    };
    const openReview = (row) => {
      const rev = reviewedRev(row);
      if (!rev) return;
      if (rev.id === activeRev.id && mediaRef.current && mediaRef.current.readyState >= 1) {
        playFrom(mediaRef.current, Number(row.time_s));
        return;
      }
      pendingJump.current = { key: fileKey(rev), time: Number(row.time_s) };
      setSelectedVideoId(rev.id);
    };
    const onReviewMediaReady = (ev) => {
      const jump = pendingJump.current;
      pendingJump.current = null;
      if (jump && jump.key === revKey) playFrom(ev.currentTarget, jump.time);
    };

    async function submitAssetReview(decision) {
      if (!activeRev || replaced) return;
      const reviewed = activeAsset;
      const sent = { key: draft.key, note: note.trim(), stamp: stampedTime };
      const stillHere = () => draft.isOpen(sent.key);
      if (decision === "feedback" && !note.trim()) {
        setFormErr("Feedback requires a note.");
        return;
      }
      const op = beginOp();
      setFormErr("");
      try {
        await apiFetch("/reviews", {
          method: "POST",
          body: {
            video_id: activeRev.id,
            version: activeRev.version,
            fingerprint: activeRev.fingerprint,
            decision: decision,
            note: sent.note,
            time_s: sent.stamp,
            reviewer: reviewer.trim() || "owner",
            source: "hermes-dashboard",
          },
        });
        draft.saved(sent.key, sent);
        await loadSnapshot();
        // Snapshot refresh may fail (it swallows errors), so reload history
        // directly for the asset currently on screen, not the captured one.
        if (activeAssetRef.current) loadReviews(activeAssetRef.current);
      } catch (err) {
        const message = String((err && err.message) || err);
        if (stillHere()) setFormErr(message);
        else setError("The review of " + reviewed.title + " was not saved: " + message);
      } finally {
        endOp(op);
      }
    }

    async function submitEpisodeGate(decision) {
      if (!activeEpisode) return;
      if (decision === "feedback" && !note.trim()) {
        setFormErr("Requesting episode changes requires a note.");
        return;
      }
      const decided = activeEpisode;
      const sent = { key: draft.key, note: note.trim(), stamp: null };
      const op = beginOp();
      setFormErr("");
      try {
        await apiFetch("/episode-reviews", {
          method: "POST",
          body: {
            project_id: decided.project_id,
            episode_id: decided.episode_id,
            decision: decision,
            note: sent.note,
            reviewer: reviewer.trim() || "owner",
            source: "hermes-dashboard",
          },
        });
        draft.saved(sent.key, sent);
        await loadSnapshot();
      } catch (err) {
        const message = String((err && err.message) || err);
        if (draft.isOpen(sent.key)) setFormErr(message);
        else setError("The decision on " + decided.title + " was not saved: " + message);
      } finally {
        endOp(op);
      }
    }

    async function triggerSync() {
      const op = beginOp();
      try {
        const result = await apiFetch("/sync-kanban", { method: "POST", body: {} });
        await loadSnapshot();
        const failed = (result && result.failed) || [];
        if (failed.length) setError("Could not sync " + failed.map((item) => item.board || "Kanban").join(", ") + ": " + failed[0].error);
      } catch (err) {
        setError(String((err && err.message) || err));
      } finally {
        endOp(op);
      }
    }

    function Btn(label, onClick, variant, disabled) {
      if (Button) {
        return e(Button, { variant: variant || "outline", size: "sm", onClick: onClick, disabled: disabled }, label);
      }
      return e("button", { type: "button", onClick: onClick, disabled: disabled }, label);
    }

    // One choice out of a few, with the current one announced as pressed.
    function Choice(label, options, value, onChange) {
      return e(
        "div",
        { className: "hsr-choice", role: "group", "aria-label": label },
        options.map((option) =>
          e("button", { key: option[0], type: "button", "aria-pressed": value === option[0], onClick: () => onChange(option[0]) }, option[1])
        )
      );
    }

    const banner = error && snap
      ? e("div", { className: "hsr-banner", role: "alert" }, e("span", null, error), e("button", { type: "button", className: "hsr-link", onClick: () => setError("") }, "Dismiss"))
      : null;

    if (loading && !snap) {
      return e("div", { className: "hsr-root" }, e("p", null, "Loading Screening Room…"));
    }

    if (error && !snap) {
      return e(
        "div",
        { className: "hsr-root" },
        e("div", { className: "hsr-panel" }, e("strong", null, "Screening Room unavailable"), e("p", null, error), Btn("Retry", loadSnapshot, "default"))
      );
    }

    // Asset Review Viewer
    if (activeAsset && activeRev) {
      const siblings = activeEpisode ? activeEpisode.assets || [] : allAssets;
      const idx = siblings.findIndex((a) => a.asset_id === activeAsset.asset_id);
      const prevAsset = idx > 0 ? siblings[idx - 1] : null;
      const nextAsset = idx >= 0 && idx < siblings.length - 1 ? siblings[idx + 1] : null;

      return e(
        "div",
        { className: "hsr-root" },
        banner,
        e(
          "div",
          { className: "hsr-toolbar" },
          e(
            "div",
            { className: "hsr-toolbar-group" },
            Btn(activeEpisode ? "← " + activeEpisode.code : "← Back", () => { setSelectedAssetId(null); setSelectedVideoId(null); setFormErr(""); }, "ghost"),
            e("h2", { className: "hsr-title" }, activeAsset.title),
            decisionBadge(revisionState(activeAsset, activeRev))
          ),
          e(
            "div",
            { className: "hsr-toolbar-group" },
            prevAsset ? Btn("← Prev", () => { setSelectedAssetId(prevAsset.asset_id); setSelectedVideoId(prevAsset.latest_id); }, "outline") : null,
            nextAsset ? Btn("Next →", () => { setSelectedAssetId(nextAsset.asset_id); setSelectedVideoId(nextAsset.latest_id); }, "outline") : null,
            Btn("Download", () => saveFile(activeRev).catch((err) => setError(String((err && err.message) || err))), "ghost")
          )
        ),
        e(
          "div",
          { className: "hsr-viewer-grid" },
          e(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: 12 } },
            e(MediaStage, { rev: activeRev, mediaRef: mediaRef, onReady: onReviewMediaReady }),
            e(
              "div",
              { className: "hsr-panel", style: { display: "flex", flexDirection: "column", gap: 8 } },
              e(
                "div",
                { className: "hsr-toolbar-group" },
                (activeAsset.revisions || []).map((rev) =>
                  e(
                    "span",
                    { key: rev.id },
                    Btn(
                      rev.revision + (rev.is_latest ? " (latest)" : ""),
                      () => setSelectedVideoId(rev.id),
                      rev.id === activeRev.id ? "default" : "secondary"
                    )
                  )
                )
              ),
              e("div", { className: "hsr-meta-row" }, e("span", null, activeRev.filename + " · " + fmtBytes(activeRev.size))),
              activeRev.note ? e("p", { className: "hsr-note" }, shortHashes(activeRev.note)) : null
            )
          ),
          e(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: 12 } },
            e(
              "div",
              { className: "hsr-panel", style: { display: "flex", flexDirection: "column", gap: 8 } },
              e(
                "div",
                { className: "hsr-meta-row" },
                e("strong", null, "Review " + activeRev.revision),
                activeRev.media_type === "video" || activeRev.media_type === "audio"
                  ? Btn(
                      stampedTime !== null ? "At " + fmtSeconds(stampedTime) : "Stamp time",
                      () => {
                        if (mediaRef.current && Number.isFinite(mediaRef.current.currentTime)) {
                          draft.setStamp(stampOf(mediaRef.current.currentTime));
                        }
                      },
                      "outline"
                    )
                  : null
              ),
              Input
                ? e(Input, { value: reviewer, onChange: editReviewer, placeholder: "Reviewer", "aria-label": "Reviewer" })
                : e("input", { value: reviewer, onChange: editReviewer, placeholder: "Reviewer", "aria-label": "Reviewer" }),
              e("textarea", {
                className: "hsr-textarea",
                value: note,
                onChange: (ev) => setNote(ev.target.value),
                placeholder: "Creative notes or requested changes…",
                "aria-label": "Review note",
              }),
              formErr ? e("div", { className: "hsr-form-error", role: "alert" }, formErr) : null,
              replaced
                ? e(
                    "div",
                    { className: "hsr-form-error", role: "alert" },
                    activeRev.revision + " was replaced on disk after you opened it. Watch the new file before you review it. ",
                    e("button", { type: "button", className: "hsr-link", onClick: () => { draft.carryTo(revKey); setSubject({ id: activeRev.id, file: revKey }); } }, "Review the new file")
                  )
                : null,
              e(
                "div",
                { className: "hsr-toolbar-group" },
                Btn("Approve", () => submitAssetReview("approved"), "default", saving || replaced),
                Btn("Send Feedback", () => submitAssetReview("feedback"), "secondary", saving || replaced)
              )
            ),
            e(
              "div",
              { className: "hsr-panel", style: { display: "flex", flexDirection: "column", gap: 8 } },
              e("strong", { style: { fontSize: 13 } }, "Review History (" + reviews.length + ")"),
              reviews.length === 0
                ? e("p", { className: "hsr-meta-row" }, "No reviews yet.")
                : reviews.map((row) =>
                    e(
                      "div",
                      { key: row.id, className: "hsr-history-item" },
                      e(
                        "div",
                        { className: "hsr-meta-row" },
                        e(
                          "span",
                          { style: { display: "flex", alignItems: "center", gap: 6 } },
                          decisionBadge(row.decision),
                          row.time_s !== null && row.time_s !== undefined
                            ? Btn(
                                "@ " + fmtSeconds(row.time_s),
                                () => openReview(row),
                                "ghost",
                                !reviewedRev(row)
                              )
                            : null,
                          reviewedRev(row)
                            ? reviewedRev(row).id === activeRev.id ? null : e("span", null, "on " + reviewedRev(row).revision)
                            : e("span", null, "on a file since replaced")
                        ),
                        e("span", null, row.reviewer + " · " + (row.created_utc || "").slice(0, 16).replace("T", " "))
                      ),
                      row.note ? e("div", { style: { whiteSpace: "pre-wrap" } }, row.note) : null
                    )
                  )
            )
          )
        )
      );
    }

    // Episode Gate & Assets view
    if (activeEpisode && view === "projects") {
      return e(
        "div",
        { className: "hsr-root" },
        banner,
        e(
          "div",
          { className: "hsr-toolbar" },
          e(
            "div",
            { className: "hsr-toolbar-group" },
            Btn("← Projects", () => { setSelectedEpisode(null); setFormErr(""); }, "ghost"),
            e("h2", { className: "hsr-title" }, activeEpisode.title),
            activeEpisode.release && !activeEpisode.gate_decision && !gateFeedbackOpen(activeEpisode) ? null : decisionBadge(activeEpisode.gate_decision, true),
            gateFeedbackOpen(activeEpisode) ? null : releaseBadge(activeEpisode)
          ),
          Btn("Refresh", loadSnapshot, "outline", loading)
        ),
        activeEpisode.cut
          ? e(EpisodeTimeline, { projectId: activeEpisode.project_id, episodeId: activeEpisode.episode_id, refreshKey: refreshKey })
          : null,
        e(
          "div",
          { className: "hsr-two-col" },
          e(
            "div",
            { className: "hsr-panel", style: { display: "flex", flexDirection: "column", gap: 10 } },
            e("strong", null, "Episode Gate"),
            activeEpisode.description ? e("p", { className: "hsr-note" }, activeEpisode.description) : null,
            e(ProgressBar, {
              approved: activeEpisode.approved_assets,
              feedback: activeEpisode.feedback_assets,
              open: activeEpisode.unreviewed_assets,
              closed: activeEpisode.closed_assets,
              total: activeEpisode.asset_count,
            }),
            e("textarea", {
              className: "hsr-textarea",
              value: note,
              onChange: (ev) => setNote(ev.target.value),
              placeholder: "Episode gate decision note…",
              "aria-label": "Gate note",
            }),
            formErr ? e("div", { className: "hsr-form-error", role: "alert" }, formErr) : null,
            e(
              "div",
              { className: "hsr-toolbar-group" },
              Btn("Approve Episode", () => submitEpisodeGate("approved"), "default", saving),
              Btn("Request Changes", () => submitEpisodeGate("feedback"), "secondary", saving)
            )
          ),
          e(
            "div",
            { className: "hsr-panel", style: { display: "flex", flexDirection: "column", gap: 8 } },
            e("strong", null, "Kanban Pipeline"),
            !activeEpisode.kanban
              ? e("p", { className: "hsr-meta-row" }, "No linked Kanban board for this episode.")
              : e(
                  React.Fragment,
                  null,
                  e(
                    "div",
                    { className: "hsr-meta-row" },
                    e("span", null, "Board: " + activeEpisode.kanban.board),
                    e("span", null, activeEpisode.kanban.done_cards + "/" + activeEpisode.kanban.total_cards + " done")
                  ),
                  activeEpisode.kanban.gate_card
                    ? e(
                        "div",
                        { className: "hsr-history-item" },
                        e("strong", null, activeEpisode.kanban.gate_card.title),
                        e("span", { className: "hsr-meta-row" }, "Status: " + activeEpisode.kanban.gate_card.status)
                      )
                    : null
                )
          )
        ),
        e(
          "div",
          { className: "hsr-grid" },
          (activeEpisode.assets || []).map((asset) =>
            e(
              "button",
              {
                key: asset.asset_id,
                type: "button",
                className: "hsr-card",
                onClick: () => {
                  setSelectedAssetId(asset.asset_id);
                  setSelectedVideoId(asset.latest_id);
                },
              },
              e(
                "div",
                { className: "hsr-meta-row" },
                e("strong", { style: { color: "inherit", fontSize: 14 } }, asset.title),
                decisionBadge(reviewState(asset))
              ),
              asset.note ? e("div", { className: "hsr-card-note" }, shortHashes(asset.note)) : null,
              e("div", { className: "hsr-meta-row" }, e("span", null, asset.latest_revision + " · " + fmtBytes(asset.latest_size)))
            )
          )
        )
      );
    }

    // Home view: Projects & Episodes or All Assets
    const q = query.trim().toLowerCase();
    const projectTitle = {};
    projects.forEach((proj) => { projectTitle[proj.project_id] = proj.title || ""; });
    const filteredAssets = allAssets.filter((a) => {
      if (statusFilter === "closed" && !isClosed(a)) return false;
      if (!["all", "closed"].includes(statusFilter) && reviewState(a) !== statusFilter) return false;
      if (!q) return true;
      return (a.title + " " + a.project_id + " " + projectTitle[a.project_id] + " " + a.episode_id + " " + (a.note || "")).toLowerCase().includes(q);
    });

    const episodeMatches = (ep) =>
      episodeMatchesFilter(ep, statusFilter) &&
      (!q || (ep.title + " " + ep.episode_id + " " + ep.project_id + " " + projectTitle[ep.project_id] + " " + (ep.description || "")).toLowerCase().includes(q));
    const filteredProjects = projects
      .map((proj) => Object.assign({}, proj, { shown: (proj.episodes || []).filter(episodeMatches) }))
      .filter((proj) => proj.shown.length || (!q && statusFilter === "all"));
    const nothing = view === "projects" ? projects.length > 0 && !filteredProjects.length : allAssets.length > 0 && !filteredAssets.length;

    return e(
      "div",
      { className: "hsr-root" },
      banner,
      e(
        "div",
        { className: "hsr-toolbar" },
        e(
          "div",
          { className: "hsr-toolbar-group" },
          Choice("View", [["projects", "Projects"], ["assets", "All Assets (" + allAssets.length + ")"]], view, setView)
        ),
        e(
          "div",
          { className: "hsr-toolbar-group" },
          Input
            ? e(Input, { value: query, onChange: (ev) => setQuery(ev.target.value), placeholder: "Search…", "aria-label": "Search", style: { width: 200 } })
            : e("input", { value: query, onChange: (ev) => setQuery(ev.target.value), placeholder: "Search…" }),
          e(
            "div",
            { className: "hsr-choice", role: "group", "aria-label": "Status" },
            [["all", "All"], ["open", "Needs review"], ["feedback", "Feedback"], ["approved", "Approved"], ["closed", "Closed"]].map((option) =>
              e(
                "button",
                { key: option[0], type: "button", "aria-pressed": statusFilter === option[0], "data-seg": option[0], onClick: () => setStatusFilter(option[0]) },
                option[1]
              )
            )
          ),
          Btn("Sync Kanban", triggerSync, "outline", saving),
          Btn("Refresh", loadSnapshot, "outline", loading)
        )
      ),
      nothing
        ? e(
            "div",
            { className: "hsr-panel hsr-empty" },
            e("span", null, "Nothing matches this search and filter."),
            e("button", { type: "button", className: "hsr-link", onClick: () => { setQuery(""); setStatusFilter("all"); } }, "Clear filters")
          )
        : null,
      view === "projects"
        ? projects.length === 0
          ? e("div", { className: "hsr-panel" }, "No screening projects yet. Configure library_root or publish an asset via screening_publish_asset.")
          : filteredProjects.map((proj) =>
              e(
                "div",
                { key: proj.project_id, style: { display: "flex", flexDirection: "column", gap: 10 } },
                e(
                  "div",
                  { className: "hsr-meta-row" },
                  e("h2", { className: "hsr-title" }, proj.title),
                  e("span", null, proj.episode_count + " episodes · " + proj.asset_count + " assets")
                ),
                e(
                  "div",
                  { className: "hsr-grid" },
                  proj.shown.map((ep) =>
                      e(
                        "button",
                        {
                          key: ep.project_id + ":" + ep.episode_id,
                          type: "button",
                          className: "hsr-card",
                          onClick: () => {
                            setSelectedProject(ep.project_id);
                            setSelectedEpisode(ep.episode_id);
                          },
                        },
                        e(
                          "div",
                          { className: "hsr-meta-row" },
                          e("span", { className: "hsr-num" }, ep.code + (ep.cut && ep.cut.duration_s ? " · " + fmtSeconds(Math.floor(ep.cut.duration_s)) : "")),
                          decisionBadge(ep.gate_decision, true),
                          gateFeedbackOpen(ep) ? null : releaseBadge(ep)
                        ),
                        e("div", { className: "hsr-card-title" }, ep.title),
                        ep.cut ? e(CutStrip, { strip: ep.cut.strip }) : null,
                        e(ProgressBar, {
                          approved: ep.approved_assets,
                          feedback: ep.feedback_assets,
                          open: ep.unreviewed_assets,
                          closed: ep.closed_assets,
                          total: ep.asset_count,
                        })
                      )
                    )
                )
              )
            )
        : e(
            "div",
            { className: "hsr-grid" },
            filteredAssets.map((asset) =>
              e(
                "button",
                {
                  key: asset.asset_id,
                  type: "button",
                  className: "hsr-card",
                  onClick: () => {
                    setSelectedProject(asset.project_id);
                    setSelectedEpisode(asset.episode_id);
                    setSelectedAssetId(asset.asset_id);
                    setSelectedVideoId(asset.latest_id);
                  },
                },
                e(
                  "div",
                  { className: "hsr-meta-row" },
                  e("span", null, asset.project_id + " / " + asset.episode_id),
                  decisionBadge(reviewState(asset))
                ),
                e("div", { className: "hsr-card-title" }, asset.title),
                e("div", { className: "hsr-meta-row" }, e("span", null, asset.latest_revision + " · " + fmtBytes(asset.latest_size)))
              )
            )
          )
    );
  }

  // Direct deep-link entry never mounts the snapshot-based review page.
  function ScreeningRoomPage(props) {
    const timeline = timelineParams();
    if (timeline) return e(AssemblyTimelinePage, { scope: timeline, ...(props || {}) });
    return e(ScreeningRoomDashboardPage, props || {});
  }

  if (window.__HERMES_PLUGINS__ && typeof window.__HERMES_PLUGINS__.register === "function") {
    window.__HERMES_PLUGINS__.register(PLUGIN_ID, ScreeningRoomPage);
  }
})();