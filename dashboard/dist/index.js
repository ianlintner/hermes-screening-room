/* Hermes Screening Room Web Dashboard plugin — plain IIFE, no build step required. */
(function () {
  "use strict";

  const SDK = window.__HERMES_PLUGIN_SDK__;
  if (!SDK) return;
  const React = SDK.React;
  const hooks = SDK.hooks || {};
  const components = SDK.components || {};
  const Badge = components.Badge;
  const Button = components.Button;
  const Input = components.Input;
  const Separator = components.Separator;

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

  // Media subresources cannot carry custom headers, so fetch the authorized
  // bytes with the same capability and expose them as a short-lived object URL.
  async function apiFetchBytes(path, capability) {
    const url = withProfile(API_BASE + path);
    const res = await fetch(url, {
      method: "GET",
      headers: assemblyHeaders(capability),
      credentials: "same-origin",
    });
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
    const res = await fetch(url, {
      method: requestOpts.method || "GET",
      headers: headers,
      body: requestOpts.body ? JSON.stringify(requestOpts.body) : undefined,
      credentials: "same-origin",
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

  function decisionBadge(decision) {
    const labels = { approved: "Approved", feedback: "Feedback", published: "Published, not approved", episode_approved: "Episode approved" };
    const label = labels[decision] || "Needs review";
    const variant = decision === "approved" ? "default" : decision === "feedback" ? "destructive" : "secondary";
    if (Badge) return e(Badge, { variant: variant }, label);
    return e("span", { style: { fontSize: 11, fontWeight: 600 } }, label);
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
                        src: mediaUrl,
                        controls: true,
                        playsInline: true,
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

  // Phones play video fullscreen; iPhone Safari only offers the webkit video call.
  function playFullscreen(ev) {
    const video = ev.currentTarget;
    if (!isPhone() || document.fullscreenElement) return;
    try {
      if (video.requestFullscreen) {
        Promise.resolve(video.requestFullscreen())
          .then(() => {
            if (video.videoWidth > video.videoHeight && window.screen.orientation && window.screen.orientation.lock) {
              return window.screen.orientation.lock("landscape");
            }
          })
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
    const [note, setNote] = useState("");
    const [stampedTime, setStampedTime] = useState(null);
    const [saving, setSaving] = useState(false);
    const [formErr, setFormErr] = useState("");
    const mediaRef = useRef(null);

    const loadSnapshot = useCallback(async () => {
      setLoading(true);
      setError("");
      try {
        const data = await apiFetch("/snapshot");
        setSnap(data);
        if (data && data.config && data.config.default_reviewer && reviewer === "owner") {
          setReviewer(data.config.default_reviewer);
        }
      } catch (err) {
        setError(String((err && err.message) || err || "Failed to load Screening Room"));
      } finally {
        setLoading(false);
      }
    }, [reviewer]);

    useEffect(() => {
      loadSnapshot();
    }, [loadSnapshot]);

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

    const activeRev = useMemo(() => {
      if (!activeAsset) return null;
      const revs = activeAsset.revisions || [];
      if (selectedVideoId) {
        const hit = revs.find((r) => r.id === selectedVideoId);
        if (hit) return hit;
      }
      return revs[0] || null;
    }, [activeAsset, selectedVideoId]);

    const loadReviews = useCallback(async (asset) => {
      if (!asset || !asset.revisions || !asset.revisions.length) {
        setReviews([]);
        return;
      }
      const ids = asset.revisions.map((r) => r.id).join(",");
      try {
        const rows = await apiFetch("/reviews?videos=" + encodeURIComponent(ids) + "&limit=100");
        setReviews(Array.isArray(rows) ? rows : []);
      } catch {
        setReviews([]);
      }
    }, []);

    useEffect(() => {
      if (activeAsset) loadReviews(activeAsset);
    }, [activeAsset, loadReviews]);

    // A note typed against one asset or episode must never be filed against another.
    useEffect(() => {
      setNote("");
      setStampedTime(null);
      setFormErr("");
    }, [selectedAssetId, selectedEpisode]);

    async function submitAssetReview(decision) {
      if (!activeRev) return;
      if (decision === "feedback" && !note.trim()) {
        setFormErr("Feedback requires a note.");
        return;
      }
      setSaving(true);
      setFormErr("");
      try {
        await apiFetch("/reviews", {
          method: "POST",
          body: {
            video_id: activeRev.id,
            version: activeRev.version,
            decision: decision,
            note: note.trim(),
            time_s: stampedTime,
            reviewer: reviewer.trim() || "owner",
            source: "hermes-dashboard",
          },
        });
        setNote("");
        setStampedTime(null);
        await loadSnapshot();
        await loadReviews(activeAsset);
      } catch (err) {
        setFormErr(String((err && err.message) || err));
      } finally {
        setSaving(false);
      }
    }

    async function submitEpisodeGate(decision) {
      if (!activeEpisode) return;
      if (decision === "feedback" && !note.trim()) {
        setFormErr("Requesting episode changes requires a note.");
        return;
      }
      setSaving(true);
      setFormErr("");
      try {
        await apiFetch("/episode-reviews", {
          method: "POST",
          body: {
            project_id: activeEpisode.project_id,
            episode_id: activeEpisode.episode_id,
            decision: decision,
            note: note.trim(),
            reviewer: reviewer.trim() || "owner",
            source: "hermes-dashboard",
          },
        });
        setNote("");
        await loadSnapshot();
      } catch (err) {
        setFormErr(String((err && err.message) || err));
      } finally {
        setSaving(false);
      }
    }

    async function triggerSync() {
      setSaving(true);
      try {
        await apiFetch("/sync-kanban", { method: "POST", body: {} });
        await loadSnapshot();
      } catch (err) {
        setError(String((err && err.message) || err));
      } finally {
        setSaving(false);
      }
    }

    function Btn(label, onClick, variant, disabled) {
      if (Button) {
        return e(Button, { variant: variant || "outline", size: "sm", onClick: onClick, disabled: disabled }, label);
      }
      return e("button", { type: "button", onClick: onClick, disabled: disabled }, label);
    }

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
      const mediaUrl = withProfile(
        API_BASE + "/media/" + encodeURIComponent(activeRev.id) + "?rev=" + encodeURIComponent(activeRev.version || "")
      );
      const siblings = activeEpisode ? activeEpisode.assets || [] : allAssets;
      const idx = siblings.findIndex((a) => a.asset_id === activeAsset.asset_id);
      const prevAsset = idx > 0 ? siblings[idx - 1] : null;
      const nextAsset = idx >= 0 && idx < siblings.length - 1 ? siblings[idx + 1] : null;

      return e(
        "div",
        { className: "hsr-root" },
        e(
          "div",
          { className: "hsr-toolbar" },
          e(
            "div",
            { className: "hsr-toolbar-group" },
            Btn("← Back", () => { setSelectedAssetId(null); setSelectedVideoId(null); setFormErr(""); }, "ghost"),
            e("strong", null, activeAsset.title),
            decisionBadge(revisionState(activeAsset, activeRev))
          ),
          e(
            "div",
            { className: "hsr-toolbar-group" },
            prevAsset ? Btn("← Prev", () => { setSelectedAssetId(prevAsset.asset_id); setSelectedVideoId(prevAsset.latest_id); }, "outline") : null,
            nextAsset ? Btn("Next →", () => { setSelectedAssetId(nextAsset.asset_id); setSelectedVideoId(nextAsset.latest_id); }, "outline") : null,
            e("a", { href: mediaUrl + "&download=1", download: activeRev.filename, style: { fontSize: 12 } }, "Download")
          )
        ),
        e(
          "div",
          { className: "hsr-viewer-grid" },
          e(
            "div",
            { style: { display: "flex", flexDirection: "column", gap: 12 } },
            e(
              "div",
              { className: "hsr-media-stage" },
              activeRev.media_type === "video"
                ? e("video", { key: activeRev.id + ":" + activeRev.version, ref: mediaRef, src: mediaUrl, controls: true, playsInline: !(isPhone() && !document.documentElement.requestFullscreen), preload: "metadata", onPlay: playFullscreen })
                : activeRev.media_type === "audio"
                  ? e("div", { style: { padding: 16, background: "transparent" } }, e("audio", { key: activeRev.id, ref: mediaRef, src: mediaUrl, controls: true, style: { width: "100%" } }))
                  : e("img", { src: mediaUrl, alt: activeRev.title || activeRev.filename })
            ),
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
              activeRev.note ? e("p", { style: { margin: 0, fontSize: 13, whiteSpace: "pre-wrap" } }, activeRev.note) : null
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
                          setStampedTime(Math.round(mediaRef.current.currentTime * 100) / 100);
                        }
                      },
                      "outline"
                    )
                  : null
              ),
              Input
                ? e(Input, { value: reviewer, onChange: (ev) => setReviewer(ev.target.value), placeholder: "Reviewer" })
                : e("input", { value: reviewer, onChange: (ev) => setReviewer(ev.target.value), placeholder: "Reviewer" }),
              e("textarea", {
                className: "hsr-textarea",
                value: note,
                onChange: (ev) => setNote(ev.target.value),
                placeholder: "Creative notes or requested changes…",
              }),
              formErr ? e("div", { style: { color: "#f87171", fontSize: 12 } }, formErr) : null,
              e(
                "div",
                { className: "hsr-toolbar-group" },
                Btn("Approve", () => submitAssetReview("approved"), "default", saving),
                Btn("Send Feedback", () => submitAssetReview("feedback"), "secondary", saving)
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
                                () => {
                                  if (mediaRef.current) {
                                    mediaRef.current.currentTime = Number(row.time_s);
                                    mediaRef.current.play && mediaRef.current.play().catch(() => {});
                                  }
                                },
                                "ghost"
                              )
                            : null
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
        e(
          "div",
          { className: "hsr-toolbar" },
          e(
            "div",
            { className: "hsr-toolbar-group" },
            Btn("← Projects", () => { setSelectedEpisode(null); setFormErr(""); }, "ghost"),
            e("strong", null, activeEpisode.title),
            activeEpisode.release && !activeEpisode.gate_decision ? null : decisionBadge(activeEpisode.gate_decision),
            releaseBadge(activeEpisode)
          ),
          Btn("Refresh", loadSnapshot, "outline")
        ),
        e(
          "div",
          { className: "hsr-two-col" },
          e(
            "div",
            { className: "hsr-panel", style: { display: "flex", flexDirection: "column", gap: 10 } },
            e("strong", null, "Episode Gate"),
            activeEpisode.description ? e("p", { style: { margin: 0, fontSize: 13 } }, activeEpisode.description) : null,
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
            }),
            formErr ? e("div", { style: { color: "#f87171", fontSize: 12 } }, formErr) : null,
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
              asset.note ? e("div", { style: { fontSize: 12, opacity: 0.8 } }, asset.note.slice(0, 140)) : null,
              e("div", { className: "hsr-meta-row" }, e("span", null, asset.latest_revision + " · " + fmtBytes(asset.latest_size)))
            )
          )
        )
      );
    }

    // Home view: Projects & Episodes or All Assets
    const q = query.trim().toLowerCase();
    const filteredAssets = allAssets.filter((a) => {
      if (statusFilter === "closed" && !isClosed(a)) return false;
      if (!["all", "closed"].includes(statusFilter) && reviewState(a) !== statusFilter) return false;
      if (!q) return true;
      return (a.title + " " + a.project_id + " " + a.episode_id + " " + (a.note || "")).toLowerCase().includes(q);
    });

    return e(
      "div",
      { className: "hsr-root" },
      e(
        "div",
        { className: "hsr-toolbar" },
        e(
          "div",
          { className: "hsr-toolbar-group" },
          Btn("Projects", () => setView("projects"), view === "projects" ? "default" : "outline"),
          Btn("All Assets (" + allAssets.length + ")", () => setView("assets"), view === "assets" ? "default" : "outline")
        ),
        e(
          "div",
          { className: "hsr-toolbar-group" },
          Input
            ? e(Input, { value: query, onChange: (ev) => setQuery(ev.target.value), placeholder: "Search…", style: { width: 200 } })
            : e("input", { value: query, onChange: (ev) => setQuery(ev.target.value), placeholder: "Search…" }),
          Btn("All", () => setStatusFilter("all"), statusFilter === "all" ? "secondary" : "ghost"),
          Btn("Open", () => setStatusFilter("open"), statusFilter === "open" ? "secondary" : "ghost"),
          Btn("Feedback", () => setStatusFilter("feedback"), statusFilter === "feedback" ? "secondary" : "ghost"),
          Btn("Approved", () => setStatusFilter("approved"), statusFilter === "approved" ? "secondary" : "ghost"),
          Btn("Closed", () => setStatusFilter("closed"), statusFilter === "closed" ? "secondary" : "ghost"),
          Btn("Sync Kanban", triggerSync, "outline", saving),
          Btn("Refresh", loadSnapshot, "outline")
        )
      ),
      Separator ? e(Separator, null) : null,
      view === "projects"
        ? projects.length === 0
          ? e("div", { className: "hsr-panel" }, "No screening projects yet. Configure library_root or publish an asset via screening_publish_asset.")
          : projects.map((proj) =>
              e(
                "div",
                { key: proj.project_id, style: { display: "flex", flexDirection: "column", gap: 10 } },
                e(
                  "div",
                  { className: "hsr-meta-row" },
                  e("strong", { style: { fontSize: 15, color: "inherit" } }, proj.title),
                  e("span", null, proj.episode_count + " episodes · " + proj.asset_count + " assets")
                ),
                e(
                  "div",
                  { className: "hsr-grid" },
                  (proj.episodes || [])
                    .filter((ep) => episodeMatchesFilter(ep, statusFilter))
                    .filter((ep) => !q || (ep.title + " " + ep.episode_id + " " + (ep.description || "")).toLowerCase().includes(q))
                    .map((ep) =>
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
                          e("strong", { style: { color: "inherit" } }, ep.code),
                          (!gateFeedbackOpen(ep) && releaseBadge(ep)) || decisionBadge(ep.gate_decision)
                        ),
                        e("div", { style: { fontWeight: 600, fontSize: 14 } }, ep.title),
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
                e("div", { style: { fontWeight: 600, fontSize: 14 } }, asset.title),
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