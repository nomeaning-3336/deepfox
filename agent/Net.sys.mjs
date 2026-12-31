/* deepfox agent — network: traffic log, capture-to-folder, upstream proxy,
 * request rules, certificate trust, crafted requests.
 *
 * Everything hangs off necko's own observation points, the ones DevTools'
 * network monitor uses: the http-on-* observer topics, the HTTP activity
 * distributor (wire-level request/response heads) and nsITraceableChannel
 * (response bodies). Proxying uses a channel filter on the protocol proxy
 * service, the mechanism behind the WebExtension proxy API, so no proxy
 * preference in the profile is touched.
 */
import { Core, DeepfoxError } from "resource://deepfox/Core.sys.mjs";
import { setTimeout, clearTimeout } from "resource://gre/modules/Timer.sys.mjs";

const lazy = {};
ChromeUtils.defineESModuleGetters(lazy, {
  NetUtil: "resource://gre/modules/NetUtil.sys.mjs",
});

const ACT = Ci.nsIHttpActivityObserver;
const SEGMENT_SIZE = 65536;

const state = {
  seq: 0,
  inFlight: new Map(), // channelId -> exchange
  log: [], // exchanges in start order
  maxEntries: 3000,
  bodyLimit: 5 * 1024 * 1024, // per body
  bodyBudget: 192 * 1024 * 1024, // all retained bodies
  bodyBytes: 0,
  includeBackground: false,
  capture: null,
  proxy: null,
  rules: { block: [], headers: [], userAgent: null },
  ownChannels: new WeakMap(), // requests we made ourselves -> agent that asked
  tabActivity: new Map(), // tabId -> { inFlight, last }
  bodyQueue: [], // completed exchanges that received a body (oldest first)
  bodyHead: 0,
  started: false,
};

const CP = Ci.nsIContentPolicy;
const POLICY_TYPES = {
  [CP.TYPE_OTHER]: "other",
  [CP.TYPE_SCRIPT]: "script",
  [CP.TYPE_IMAGE]: "image",
  [CP.TYPE_STYLESHEET]: "stylesheet",
  [CP.TYPE_OBJECT]: "object",
  [CP.TYPE_DOCUMENT]: "document",
  [CP.TYPE_SUBDOCUMENT]: "subdocument",
  [CP.TYPE_PING]: "ping",
  [CP.TYPE_XMLHTTPREQUEST]: "xhr",
  [CP.TYPE_DTD]: "dtd",
  [CP.TYPE_FONT]: "font",
  [CP.TYPE_MEDIA]: "media",
  [CP.TYPE_WEBSOCKET]: "websocket",
  [CP.TYPE_WEB_TRANSPORT]: "webtransport",
  [CP.TYPE_CSP_REPORT]: "csp_report",
  [CP.TYPE_XSLT]: "xslt",
  [CP.TYPE_BEACON]: "beacon",
  [CP.TYPE_FETCH]: "fetch",
  [CP.TYPE_IMAGESET]: "image",
  [CP.TYPE_WEB_MANIFEST]: "manifest",
  [CP.TYPE_WEB_IDENTITY]: "webidentity",
};

const TEXT_MIME = /^(text\/|application\/(json|javascript|ecmascript|xml|xhtml\+xml|x-www-form-urlencoded|x-javascript|graphql|x-ndjson|csp-report|manifest\+json)|image\/svg\+xml)|\+(json|xml)$/i;

// ----------------------------------------------------------------- helpers
function contextOf(channel) {
  const out = { tab: null, frame: null, client: null };
  try {
    const li = channel.loadInfo;
    if (!li) {
      return out;
    }
    const id = li.targetBrowsingContextID || li.browsingContextID || li.workerAssociatedBrowsingContextID;
    if (id) {
      const bc = BrowsingContext.get(id);
      out.frame = id;
      const tab = Core.tabForBrowsingContext(bc);
      out.client = Core.clientOf(tab);
      // In the user's Firefox only tabs an agent works in count as tabs.
      if (tab && (!Core.attached || out.client)) {
        out.tab = Core.tabId(tab);
      }
    }
  } catch (e) {}
  return out;
}

function headersOf(visit) {
  const headers = [];
  try {
    visit({
      visitHeader(name, value) {
        headers.push([name, value]);
      },
    });
  } catch (e) {}
  return headers;
}

function parseHead(raw) {
  const lines = raw.split("\r\n");
  const headers = [];
  for (const line of lines.slice(1)) {
    const i = line.indexOf(":");
    if (i > 0) {
      headers.push([line.slice(0, i), line.slice(i + 1).trim()]);
    }
  }
  return { first: lines[0] ?? "", headers };
}

function bytesOf(binary) {
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i) & 0xff;
  }
  return out;
}

const headerValue = (headers, name) => {
  name = name.toLowerCase();
  return headers?.find(h => h[0].toLowerCase() === name)?.[1] ?? null;
};

function activity(tab) {
  if (tab === null) {
    return null;
  }
  let a = state.tabActivity.get(tab);
  if (!a) {
    a = { inFlight: 0, last: Date.now() };
    state.tabActivity.set(tab, a);
  }
  return a;
}

function globToRegExp(pattern) {
  const m = /^\/(.*)\/([a-z]*)$/.exec(pattern);
  if (m) {
    return new RegExp(m[1], m[2]);
  }
  return new RegExp("^" + pattern.replace(/[.+?^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*") + "$", "i");
}

/** The upload stream sometimes carries its own Content-* header preamble. */
function stripUploadPreamble(body) {
  const m = /^((?:content-[a-z-]+:[^\r\n]*\r\n)+)\r\n/i.exec(body.slice(0, 2048));
  return m ? body.slice(m[0].length) : body;
}

function readRequestBody(channel) {
  try {
    if (!(channel instanceof Ci.nsIUploadChannel)) {
      return null;
    }
    const stream = channel.uploadStream;
    if (!stream) {
      return null;
    }
    if (!(stream instanceof Ci.nsISeekableStream)) {
      return { body: "", truncated: true, size: -1 };
    }
    const pos = stream.tell();
    stream.seek(Ci.nsISeekableStream.NS_SEEK_SET, 0);
    let body = "";
    let size = 0;
    try {
      size = stream.available();
      const take = Math.min(size, state.bodyLimit);
      if (take > 0) {
        body = lazy.NetUtil.readInputStreamToString(stream, take);
      }
    } finally {
      stream.seek(Ci.nsISeekableStream.NS_SEEK_SET, pos);
    }
    const stripped = stripUploadPreamble(body);
    return { body: stripped, truncated: size > state.bodyLimit, size: size - (body.length - stripped.length) };
  } catch (e) {
    return null;
  }
}

function retainBody(ex) {
  const n = (ex.responseBody?.length ?? 0) + (ex.requestBody?.length ?? 0);
  state.bodyBytes += n;
  if (n > 0) {
    state.bodyQueue.push(ex);
  }
  // Drop the oldest retained bodies once the budget is exceeded. The queue
  // only holds completed body-bearing exchanges, so eviction is O(evicted)
  // instead of rescanning the whole request log for every body.
  while (state.bodyBytes > state.bodyBudget && state.bodyHead < state.bodyQueue.length) {
    const old = state.bodyQueue[state.bodyHead++];
    if (old === ex) {
      continue;
    }
    const bytes = (old.responseBody?.length ?? 0) + (old.requestBody?.length ?? 0);
    if (bytes) {
      state.bodyBytes -= bytes;
      old.responseBody = old.responseBody ? "" : old.responseBody;
      old.requestBody = old.requestBody ? "" : old.requestBody;
      old.bodiesEvicted = true;
    }
  }
  if (state.bodyHead > 1024) {
    state.bodyQueue = state.bodyQueue.slice(state.bodyHead);
    state.bodyHead = 0;
  }
}

function summary(ex) {
  const s = {
    id: ex.id,
    tab: ex.tab,
    method: ex.method,
    url: ex.url,
    status: ex.status ?? null,
    type: ex.type,
  };
  if (ex.mime) {
    s.mime = ex.mime;
  }
  if (ex.done) {
    s.size = ex.responseSize;
    s.ms = ex.durationMs;
  } else {
    s.pending = true;
  }
  if (ex.error) {
    s.error = ex.error;
  }
  if (ex.fromCache) {
    s.cached = true;
  }
  if (ex.proxied) {
    s.proxied = ex.proxied;
  }
  if (ex.redirectTo) {
    s.redirectTo = ex.redirectTo;
  }
  if (ex.blocked) {
    s.blocked = ex.blocked;
  }
  return s;
}

function requestRaw(ex) {
  let head = ex.requestHead;
  if (!head) {
    let path = ex.url;
    try {
      const u = new URL(ex.url);
      path = u.pathname + u.search;
    } catch (e) {}
    head = `${ex.method} ${path} HTTP/1.1\r\n` + ex.requestHeaders.map(h => `${h[0]}: ${h[1]}\r\n`).join("") + "\r\n";
  }
  return head + (ex.requestBody ?? "");
}

function responseRaw(ex, withBody = true) {
  if (ex.status === undefined || ex.status === null) {
    return `(no response: ${ex.error ?? "request did not complete"})\r\n`;
  }
  let head = ex.responseHead;
  if (!head) {
    head = `HTTP/1.1 ${ex.status} ${ex.statusText ?? ""}\r\n` + (ex.responseHeaders ?? []).map(h => `${h[0]}: ${h[1]}\r\n`).join("") + "\r\n";
  }
  return head + (withBody ? (ex.responseBody ?? "") : "");
}

function renderBody(binary, mime, headers, { max, forceBase64 = false } = {}) {
  if (binary === null || binary === undefined) {
    return null;
  }
  const size = binary.length;
  const out = { size };
  if (!size) {
    out.text = "";
    return out;
  }
  let part = binary;
  if (max !== undefined && size > max) {
    part = binary.slice(0, max);
    out.truncatedTo = max;
  }
  const type = mime || headerValue(headers, "content-type") || "";
  if (!forceBase64 && (TEXT_MIME.test(type.split(";")[0].trim()) || looksTextual(part))) {
    let charset = /charset=([^;]+)/i.exec(headerValue(headers, "content-type") ?? "")?.[1]?.trim().replace(/^"|"$/g, "") || "utf-8";
    try {
      out.text = new TextDecoder(charset, { fatal: false }).decode(bytesOf(part));
    } catch (e) {
      out.text = new TextDecoder("utf-8", { fatal: false }).decode(bytesOf(part));
    }
  } else {
    out.base64 = btoa(part);
  }
  return out;
}

function looksTextual(binary) {
  const n = Math.min(binary.length, 512);
  let odd = 0;
  for (let i = 0; i < n; i++) {
    const c = binary.charCodeAt(i);
    if (c === 0 || (c < 9) || (c > 13 && c < 32)) {
      odd++;
    }
  }
  return odd === 0;
}

// --------------------------------------------------------- response bodies
function tapResponse(channel, ex) {
  if (ex.tapped) {
    return;
  }
  ex.tapped = true;
  try {
    // Both ends blocking: required by the stream tee, which may write from
    // a background thread while we drain on the main thread.
    const sink = Cc["@mozilla.org/pipe;1"].createInstance(Ci.nsIPipe);
    sink.init(false, false, SEGMENT_SIZE, 0xffffffff, null);
    const tee = Cc["@mozilla.org/network/stream-listener-tee;1"].createInstance(Ci.nsIStreamListenerTee);
    const original = channel.QueryInterface(Ci.nsITraceableChannel).setNewListener(tee);
    let decoder = null;
    const collect = (stream, count) => {
      const data = lazy.NetUtil.readInputStreamToString(stream, count);
      ex.responseSize += data.length;
      const room = Math.max(0, state.bodyLimit - ex.chunkBytes);
      if (room) {
        ex.chunks.push(data.slice(0, room));
        ex.chunkBytes += Math.min(data.length, room);
      }
      if (data.length > room) ex.bodyTruncated = true;
    };
    const collector = {
      QueryInterface: ChromeUtils.generateQI(["nsIStreamListener"]),
      onStartRequest() {},
      onDataAvailable(request, stream, offset, count) { collect(stream, count); },
      onStopRequest() {},
    };
    const finish = () => {
      if (decoder) {
        try { decoder.onStopRequest(channel, Cr.NS_OK); } catch (e) { ex.bodyError = String(e); }
        decoder = null;
      }
      bodyDone(ex);
    };
    tee.init(original, sink.outputStream, {
      QueryInterface: ChromeUtils.generateQI(["nsIRequestObserver"]),
      onStartRequest() {
        // Never force conversion on the original channel: downloads and
        // other consumers may deliberately need its compressed bytes.
        // Decode ONLY our copy, using the same converter service DevTools
        // uses for gzip/br/zstd responses from remote content processes.
        if (channel instanceof Ci.nsIEncodedChannel && channel.contentEncodings && !channel.applyConversion && !channel.hasContentDecompressed) {
          const encodings = (headerValue(ex.responseHeaders, "content-encoding") ?? "").split(/\s*,\s*/).filter(Boolean);
          try {
            const scs = Cc["@mozilla.org/streamConverters;1"].getService(Ci.nsIStreamConverterService);
            let next = collector;
            for (const encoding of encodings) next = scs.asyncConvertData(encoding.toLowerCase(), "uncompressed", next, null);
            if (encodings.length) {
              decoder = next;
              decoder.onStartRequest(channel);
              ex.encodedBody = null;
            }
          } catch (e) {
            decoder = null;
            ex.encodedBody = encodings.join(",");
            ex.bodyError = `could not decode capture copy: ${e}`;
          }
        }
      },
      onStopRequest() {
        try {
          sink.outputStream.close();
        } catch (e) {}
      },
    });
    ex.bodyPending = true;
    ex.chunks = [];
    ex.chunkBytes = 0;
    const input = sink.inputStream;
    const reader = {
      QueryInterface: ChromeUtils.generateQI(["nsIInputStreamCallback"]),
      onInputStreamReady(stream) {
        let available = 0;
        try {
          available = stream.available();
        } catch (e) {
          finish();
          return;
        }
        if (available) {
          if (decoder) {
            decoder.onDataAvailable(channel, stream, ex.encodedOffset ?? 0, available);
            ex.encodedOffset = (ex.encodedOffset ?? 0) + available;
          } else {
            collect(stream, available);
          }
          if (ex.tab !== null) {
            activity(ex.tab).last = Date.now();
          }
        }
        stream.asyncWait(reader, 0, 0, Services.tm.mainThread);
      },
    };
    input.asyncWait(reader, 0, 0, Services.tm.mainThread);
  } catch (e) {
    ex.bodyPending = false;
    ex.bodyError = String(e.message ?? e);
  }
}

function bodyDone(ex) {
  if (ex.bodyTimer) {
    clearTimeout(ex.bodyTimer);
    ex.bodyTimer = null;
  }
  if (!ex.bodyPending) {
    return;
  }
  ex.bodyPending = false;
  ex.responseBody = ex.chunks.join("");
  ex.chunks = null;
  if (ex.responseSize > ex.responseBody.length) {
    ex.bodyTruncated = true;
  }
  maybeFinish(ex);
}

function maybeFinish(ex) {
  if (ex.done || !ex.stopped || ex.bodyPending) {
    return;
  }
  ex.done = true;
  ex.finishedAt = Date.now();
  ex.durationMs = ex.finishedAt - ex.startedAt;
  if (state.inFlight.get(ex.channelId) === ex) {
    state.inFlight.delete(ex.channelId);
  }
  if (ex.tab !== null) {
    const a = activity(ex.tab);
    a.inFlight = Math.max(0, a.inFlight - 1);
    a.last = Date.now();
  }
  retainBody(ex);
  if (state.capture) {
    queueCapture(ex);
  }
}

// ----------------------------------------------------------------- capture
function queueCapture(ex) {
  const cap = state.capture;
  if (Core.attached && ex.client !== cap.client) {
    return;
  }
  if (cap.tab !== undefined && cap.tab !== null && ex.tab !== cap.tab) {
    return;
  }
  if (cap.filter && !cap.filter.test(ex.url)) {
    return;
  }
  const n = ++cap.count;
  cap.queue = cap.queue
    .then(async () => {
      const stem = String(n).padStart(6, "0");
      const reqFile = `${stem}.request`;
      const resFile = `${stem}.response`;
      await IOUtils.write(PathUtils.join(cap.dir, reqFile), bytesOf(requestRaw(ex)));
      await IOUtils.write(PathUtils.join(cap.dir, resFile), bytesOf(responseRaw(ex, cap.bodies)));
      const line =
        JSON.stringify({
          n,
          ...summary(ex),
          time: new Date(ex.startedAt).toISOString(),
          request: reqFile,
          response: resFile,
          requestBodyBytes: ex.requestBody?.length ?? 0,
          responseBodyBytes: ex.responseBody?.length ?? 0,
          bodyTruncated: ex.bodyTruncated || undefined,
          contentEncodingStillApplied: ex.encodedBody || undefined,
        }) + "\n";
      await IOUtils.writeUTF8(PathUtils.join(cap.dir, "index.jsonl"), line, { mode: "appendOrCreate" });
      cap.written = n;
    })
    .catch(e => {
      cap.lastError = String(e.message ?? e);
    });
}

// --------------------------------------------------------------- observers
function applyRules(channel) {
  const rules = state.rules;
  if (!rules.block.length && !rules.headers.length && !rules.userAgent) {
    return null;
  }
  const url = channel.URI.spec;
  for (const re of rules.block) {
    if (re.test(url)) {
      channel.cancel(Cr.NS_ERROR_ABORT);
      return "rule";
    }
  }
  if (rules.userAgent) {
    channel.setRequestHeader("User-Agent", rules.userAgent, false);
  }
  for (const { name, value, match } of rules.headers) {
    if (match && !match.test(url)) {
      continue;
    }
    if (value === null) {
      channel.setEmptyRequestHeader?.(name);
      channel.setRequestHeader(name, "", false);
    } else {
      channel.setRequestHeader(name, value, false);
    }
  }
  return null;
}

function onModify(subject) {
  const channel = subject.QueryInterface(Ci.nsIHttpChannel);
  const own = state.ownChannels.has(channel);
  let blocked = null;
  const ctx = contextOf(channel);
  if (own) {
    ctx.client = state.ownChannels.get(channel);
  } else if (!Core.attached || (ctx.client && ctx.client === state.rules.client)) {
    try {
      blocked = applyRules(channel);
    } catch (e) {}
  }
  if (ctx.tab === null && !own && !state.includeBackground) {
    return;
  }
  const previous = state.inFlight.get(channel.channelId);
  if (previous && !previous.done) {
    // Same channel id again: an internal redirect replaced the channel.
    previous.stopped = true;
    previous.error ??= "replaced by internal redirect";
    previous.bodyPending = false;
    maybeFinish(previous);
  }
  const li = channel.loadInfo;
  const ex = {
    id: ++state.seq,
    channelId: channel.channelId,
    tab: ctx.tab,
    frame: ctx.frame,
    client: ctx.client,
    method: channel.requestMethod,
    url: channel.URI.spec,
    type: POLICY_TYPES[li?.externalContentPolicyType] ?? "other",
    startedAt: Date.now(),
    requestHeaders: headersOf(v => channel.visitRequestHeaders(v)),
    requestHead: null,
    requestBody: null,
    responseSize: 0,
    done: false,
    stopped: false,
    own,
  };
  if (blocked) {
    ex.blocked = blocked;
  }
  const upload = readRequestBody(channel);
  if (upload) {
    ex.requestBody = upload.body;
    if (upload.truncated) {
      ex.requestBodyTruncated = upload.size;
    }
  }
  state.inFlight.set(ex.channelId, ex);
  state.log.push(ex);
  if (state.log.length > state.maxEntries) {
    const dropped = state.log.splice(0, state.log.length - state.maxEntries);
    for (const d of dropped) {
      state.bodyBytes -= (d.responseBody?.length ?? 0) + (d.requestBody?.length ?? 0);
      // Dropped entries may still be referenced by bodyQueue; clear their
      // bodies so a later eviction pass cannot subtract them twice.
      d.responseBody = d.responseBody ? "" : d.responseBody;
      d.requestBody = d.requestBody ? "" : d.requestBody;
    }
  }
  if (ex.tab !== null) {
    const a = activity(ex.tab);
    a.inFlight++;
    a.last = Date.now();
  }
}

function onExamine(subject, topic) {
  const channel = subject.QueryInterface(Ci.nsIHttpChannel);
  const ex = state.inFlight.get(channel.channelId);
  if (!ex) {
    return;
  }
  try {
    ex.status = channel.responseStatus;
    ex.statusText = channel.responseStatusText;
  } catch (e) {}
  try {
    ex.protocol = channel.protocolVersion;
  } catch (e) {}
  ex.responseHeaders = headersOf(v => channel.visitOriginalResponseHeaders(v));
  if (!ex.responseHeaders.length) {
    ex.responseHeaders = headersOf(v => channel.visitResponseHeaders(v));
  }
  try {
    ex.mime = channel.contentType;
  } catch (e) {}
  if (topic !== "http-on-examine-response") {
    ex.fromCache = true;
  }
  try {
    const internal = channel.QueryInterface(Ci.nsIHttpChannelInternal);
    ex.remote = `${internal.remoteAddress}:${internal.remotePort}`;
  } catch (e) {}
  try {
    const pi = channel.QueryInterface(Ci.nsIProxiedChannel).proxyInfo;
    if (pi && pi.type !== "direct") {
      ex.proxied = `${pi.type}://${pi.host}:${pi.port}`;
    }
  } catch (e) {}
  if (ex.status >= 300 && ex.status < 400) {
    ex.redirectTo = headerValue(ex.responseHeaders, "location") ?? undefined;
  }
  try {
    // When the consumer asked for the raw (still compressed) stream, that is
    // what the tap sees; say so instead of silently storing gzip.
    if (channel.contentEncodings && !channel.applyConversion) {
      ex.encodedBody = headerValue(ex.responseHeaders, "content-encoding") ?? true;
    }
  } catch (e) {}
  tapResponse(channel, ex);
}

function onStop(subject) {
  let channel;
  try {
    channel = subject.QueryInterface(Ci.nsIHttpChannel);
  } catch (e) {
    return;
  }
  const ex = state.inFlight.get(channel.channelId);
  if (!ex || ex.stopped) {
    return;
  }
  ex.stopped = true;
  try {
    if (!Components.isSuccessCode(channel.status)) {
      ex.error = Core.resultName(channel.status);
    }
  } catch (e) {}
  try {
    ex.transferSize = channel.transferSize;
  } catch (e) {}
  if (ex.bodyPending) {
    // The tee closes its sink from onStopRequest, which may still be on its
    // way; do not let a lost notification keep the exchange open for ever.
    ex.bodyTimer = setTimeout(() => bodyDone(ex), 3000);
  }
  maybeFinish(ex);
}

const activityObserver = {
  QueryInterface: ChromeUtils.generateQI(["nsIHttpActivityObserver"]),
  isActive: true,
  observeActivity(channel, type, subtype, timestamp, extraSize, extraString) {
    if (type !== ACT.ACTIVITY_TYPE_HTTP_TRANSACTION) {
      return;
    }
    if (subtype !== ACT.ACTIVITY_SUBTYPE_REQUEST_HEADER && subtype !== ACT.ACTIVITY_SUBTYPE_RESPONSE_HEADER) {
      return;
    }
    let id;
    try {
      id = channel.QueryInterface(Ci.nsIHttpChannel).channelId;
    } catch (e) {
      return;
    }
    const ex = state.inFlight.get(id);
    if (!ex) {
      return;
    }
    if (subtype === ACT.ACTIVITY_SUBTYPE_REQUEST_HEADER) {
      // The request exactly as necko wrote it, including headers that are
      // added after http-on-modify-request (Cookie, Authorization, ...).
      ex.requestHead = extraString;
      const parsed = parseHead(extraString);
      if (parsed.headers.length) {
        ex.requestHeaders = parsed.headers;
      }
    } else {
      ex.responseHead = extraString.endsWith("\r\n\r\n") ? extraString : extraString.replace(/(\r\n)*$/, "\r\n\r\n");
    }
  },
};

// ------------------------------------------------------------------- proxy
const pps = Cc["@mozilla.org/network/protocol-proxy-service;1"].getService(Ci.nsIProtocolProxyService);

const proxyFilter = {
  QueryInterface: ChromeUtils.generateQI(["nsIProtocolProxyChannelFilter"]),
  applyFilter(channel, defaultProxyInfo, callback) {
    let info = defaultProxyInfo;
    try {
      const p = state.proxy;
      if (p && wantsProxy(p, channel)) {
        info = p.info;
      }
    } catch (e) {}
    callback.onProxyFilterResult(info);
  },
};

function wantsProxy(p, channel) {
  const host = channel.URI.host;
  for (const b of p.bypass) {
    if (host === b || host.endsWith("." + b)) {
      return false;
    }
  }
  if (p.scope === "all") {
    return true;
  }
  if (state.ownChannels.has(channel)) {
    return !Core.attached || state.ownChannels.get(channel) === p.client;
  }
  const ctx = contextOf(channel);
  if (ctx.tab === null || (Core.attached && ctx.client !== p.client)) {
    return false;
  }
  return p.scope === "tabs" || ctx.tab === p.scope;
}

function parseProxy(url, username, password) {
  let u;
  try {
    u = new URL(url.includes("://") ? url : "http://" + url);
  } catch (e) {
    throw new DeepfoxError(`not a proxy URL: ${url} (expected e.g. http://127.0.0.1:8080 or socks5://127.0.0.1:1080)`);
  }
  const scheme = u.protocol.replace(":", "").toLowerCase();
  const type = { http: "http", https: "https", socks: "socks", socks5: "socks", socks5h: "socks", socks4: "socks4", socks4a: "socks4" }[scheme];
  if (!type) {
    throw new DeepfoxError(`unsupported proxy scheme ${scheme}; use http, https, socks5 or socks4`);
  }
  const port = Number(u.port) || { http: 8080, https: 443, socks: 1080, socks4: 1080 }[type];
  username ??= decodeURIComponent(u.username) || undefined;
  password ??= decodeURIComponent(u.password) || undefined;
  let info;
  if (type.startsWith("socks")) {
    const flags = Ci.nsIProxyInfo.TRANSPARENT_PROXY_RESOLVES_HOST;
    info = username
      ? pps.newProxyInfoWithAuth(type, u.hostname, port, username, password ?? "", "", "", flags, 0, null)
      : pps.newProxyInfo(type, u.hostname, port, "", "", flags, 0, null);
  } else {
    const auth = username ? "Basic " + btoa(`${username}:${password ?? ""}`) : "";
    info = pps.newProxyInfo(type, u.hostname, port, auth, "", 0, 0, null);
  }
  return { info, display: `${type}://${u.hostname}:${port}` };
}

let localhostProxyPref = null;
function allowLocalhostProxy(on) {
  const name = "network.proxy.allow_hijacking_localhost";
  const defaults = Services.prefs.getDefaultBranch("");
  if (on && !localhostProxyPref) {
    localhostProxyPref = {
      value: defaults.getBoolPref(name, false),
      locked: Services.prefs.prefIsLocked(name),
    };
    defaults.setBoolPref(name, true);
    Services.prefs.lockPref(name);
  } else if (!on && localhostProxyPref) {
    // A locked pref ignores new defaults, so unlock it first.
    Services.prefs.unlockPref(name);
    defaults.setBoolPref(name, localhostProxyPref.value);
    if (localhostProxyPref.locked) Services.prefs.lockPref(name);
    localhostProxyPref = null;
  }
}

function proxyStatus() {
  const p = state.proxy;
  return {
    proxy: p ? p.display : null,
    scope: p ? p.scope : null,
    bypass: p ? p.bypass : [],
  };
}

function siteOf(uri) {
  try {
    return Services.eTLD.getBaseDomain(uri);
  } catch (e) {
    return uri?.asciiHost ?? ""; // an IP address or a local name
  }
}

// ----------------------------------------------------------------- exports
export const Net = {
  /** No request in flight for the tab and nothing received for `ms`. */
  isIdle(tab, ms) {
    const a = state.tabActivity.get(tab);
    if (!a) {
      return true;
    }
    return a.inFlight === 0 && Date.now() - a.last >= ms;
  },

  /**
   * The tab is still fetching what its page is made of: code, styles or data
   * from the page's own site. Adverts and trackers come from elsewhere, and
   * requests that hang on for longer are streams and long polls.
   */
  busy(tab) {
    if (!state.tabActivity.get(tab)?.inFlight) {
      return false;
    }
    const recent = Date.now() - 1500;
    const site = siteOf(Core.tabById(tab)?.linkedBrowser.currentURI);
    for (const ex of state.inFlight.values()) {
      if (ex.tab === tab && !ex.done && ex.startedAt > recent && ["xhr", "fetch", "script", "stylesheet"].includes(ex.type)) {
        if (siteOf(Services.io.newURI(ex.url)) === site) {
          return true;
        }
      }
    }
    return false;
  },

  /** Most recent top-level document exchange of a tab. */
  lastDocument(tab) {
    for (let i = state.log.length - 1; i >= 0; i--) {
      const ex = state.log[i];
      if (ex.tab === tab && ex.type === "document") {
        return ex;
      }
    }
    return null;
  },
};

function findExchange(id) {
  const ex = state.log.find(e => e.id === Number(id) && (!Core.attached || e.client === Core.client));
  if (!ex) {
    throw new DeepfoxError(`no request with id ${id} in the log (it holds the last ${state.maxEntries}); call network_list`);
  }
  return ex;
}

function selectExchanges({ tab, url, method, status, type, since, only_failed, pending } = {}) {
  let re = null;
  if (url) {
    re = /^\/.*\/[a-z]*$/.test(url) ? globToRegExp(url) : null;
  }
  const tabId = tab === undefined || tab === null ? null : Core.resolveTab(tab).id;
  const types = type ? new Set([].concat(type).map(t => String(t).toLowerCase())) : null;
  const methods = method ? new Set([].concat(method).map(m => String(m).toUpperCase())) : null;
  const { client } = Core;
  return state.log.filter(ex => {
    if (Core.attached && ex.client !== client) {
      return false;
    }
    if (tabId !== null && ex.tab !== tabId) {
      return false;
    }
    if (since !== undefined && ex.id <= Number(since)) {
      return false;
    }
    if (url && (re ? !re.test(ex.url) : !ex.url.includes(url))) {
      return false;
    }
    if (methods && !methods.has(ex.method)) {
      return false;
    }
    if (types) {
      // "xhr" also matches fetch(), the way DevTools groups them.
      if (!types.has(ex.type) && !(ex.type === "fetch" && types.has("xhr"))) {
        return false;
      }
    }
    if (status !== undefined && status !== null) {
      const s = String(status).toLowerCase();
      const code = ex.status ?? 0;
      if (/^[1-5]xx$/.test(s) ? Math.floor(code / 100) !== Number(s[0]) : code !== Number(s)) {
        return false;
      }
    }
    if (only_failed && !(ex.error || (ex.status ?? 0) >= 400)) {
      return false;
    }
    if (pending !== undefined && pending === ex.done) {
      return false;
    }
    return true;
  });
}

function harOf(exchanges) {
  const toPairs = headers => (headers ?? []).map(([name, value]) => ({ name, value }));
  const entries = exchanges.map(ex => {
    let query = [];
    try {
      query = [...new URL(ex.url).searchParams].map(([name, value]) => ({ name, value }));
    } catch (e) {}
    const reqBody = ex.requestBody ? renderBody(ex.requestBody, headerValue(ex.requestHeaders, "content-type"), ex.requestHeaders) : null;
    const resBody = renderBody(ex.responseBody ?? "", ex.mime, ex.responseHeaders);
    const entry = {
      startedDateTime: new Date(ex.startedAt).toISOString(),
      time: ex.durationMs ?? 0,
      request: {
        method: ex.method,
        url: ex.url,
        httpVersion: ex.protocol ?? "",
        cookies: [],
        headers: toPairs(ex.requestHeaders),
        queryString: query,
        headersSize: ex.requestHead?.length ?? -1,
        bodySize: ex.requestBody?.length ?? 0,
      },
      response: {
        status: ex.status ?? 0,
        statusText: ex.statusText ?? "",
        httpVersion: ex.protocol ?? "",
        cookies: [],
        headers: toPairs(ex.responseHeaders),
        content: {
          size: ex.responseSize,
          mimeType: ex.mime ?? "",
          ...(resBody?.text !== undefined ? { text: resBody.text } : { text: resBody?.base64 ?? "", encoding: "base64" }),
        },
        redirectURL: ex.redirectTo ?? "",
        headersSize: ex.responseHead?.length ?? -1,
        bodySize: ex.transferSize ?? ex.responseSize,
      },
      cache: {},
      timings: { send: 0, wait: ex.durationMs ?? 0, receive: 0 },
      serverIPAddress: ex.remote?.replace(/:\d+$/, "") ?? "",
      _tab: ex.tab,
      _resourceType: ex.type,
      _error: ex.error,
    };
    if (reqBody) {
      entry.request.postData = {
        mimeType: headerValue(ex.requestHeaders, "content-type") ?? "",
        ...(reqBody.text !== undefined ? { text: reqBody.text } : { text: reqBody.base64, encoding: "base64" }),
      };
    }
    return entry;
  });
  return {
    log: {
      version: "1.2",
      creator: { name: "deepfox", version: "1" },
      browser: { name: "Firefox", version: Services.appinfo.version },
      pages: [],
      entries,
    },
  };
}

export const methods = {
  "net.list"(p = {}) {
    const all = selectExchanges(p);
    const limit = p.limit ?? 50;
    const shown = all.slice(-limit).map(ex => {
      const s = summary(ex);
      if (s.url.length > 300) {
        s.url = s.url.slice(0, 300) + "…";
      }
      return s;
    });
    return {
      total: all.length,
      shown: shown.length,
      note: all.length > shown.length ? `showing the latest ${shown.length}; filter further or raise limit` : undefined,
      requests: shown,
    };
  },

  async "net.get"({ id, max_body = 20000, body = "both", base64 = false, save_to } = {}) {
    const ex = findExchange(id);
    if (save_to) {
      const bytes = bytesOf(ex.responseBody ?? "");
      await IOUtils.makeDirectory(PathUtils.parent(save_to), { createAncestors: true, ignoreExisting: true });
      await IOUtils.write(save_to, bytes);
      return { saved: save_to, bytes: bytes.length, url: ex.url, status: ex.status, mime: ex.mime };
    }
    const out = {
      ...summary(ex),
      time: new Date(ex.startedAt).toISOString(),
      protocol: ex.protocol,
      remote: ex.remote,
      frame: ex.frame,
      requestHeaders: ex.requestHeaders,
      responseHeaders: ex.responseHeaders ?? null,
      statusText: ex.statusText,
    };
    if (body === "both" || body === "request") {
      out.requestBody = ex.requestBody
        ? renderBody(ex.requestBody, headerValue(ex.requestHeaders, "content-type"), ex.requestHeaders, { max: max_body, forceBase64: base64 })
        : null;
      if (ex.requestBodyTruncated) {
        out.requestBodyNote = `only the first ${state.bodyLimit} of ${ex.requestBodyTruncated} bytes were kept`;
      }
    }
    if (body === "both" || body === "response") {
      out.responseBody = ex.done || ex.responseBody ? renderBody(ex.responseBody ?? "", ex.mime, ex.responseHeaders, { max: max_body, forceBase64: base64 }) : null;
      if (ex.bodyTruncated) {
        out.responseBodyNote = `only the first ${state.bodyLimit} of ${ex.responseSize} bytes were kept`;
      }
      if (ex.encodedBody) {
        out.responseBodyEncoding = `still ${ex.encodedBody}-encoded (the page asked for the raw stream)`;
      }
      if (ex.bodiesEvicted) {
        out.responseBodyNote = "body was dropped from memory to stay within the log's budget; capture to a folder to keep everything";
      }
    }
    return out;
  },

  /** The exchange as raw HTTP text, as written to capture folders. */
  "net.raw"({ id, part = "both", max_body = 20000 } = {}) {
    const ex = findExchange(id);
    const clip = s => (s.length > max_body ? s.slice(0, max_body) + `\n… [${s.length - max_body} more bytes]` : s);
    const decode = s => new TextDecoder("utf-8", { fatal: false }).decode(bytesOf(s));
    const out = { id: ex.id };
    if (part !== "response") {
      out.request = decode(clip(requestRaw(ex)));
    }
    if (part !== "request") {
      out.response = decode(clip(responseRaw(ex)));
    }
    return out;
  },

  "net.clear"({ tab } = {}) {
    const before = state.log.length;
    if (tab === undefined || tab === null) {
      state.log = state.log.filter(ex => !ex.done || (Core.attached && ex.client !== Core.client));
    } else {
      const id = Core.resolveTab(tab).id;
      state.log = state.log.filter(ex => !ex.done || ex.tab !== id);
    }
    state.bodyQueue = [];
    state.bodyHead = 0;
    state.bodyBytes = state.log.reduce((n, ex) => n + (ex.responseBody?.length ?? 0) + (ex.requestBody?.length ?? 0), 0);
    return { cleared: before - state.log.length, remaining: state.log.length };
  },

  /**
   * Write every finished exchange to a folder as NNNNNN.request /
   * NNNNNN.response (raw HTTP) plus one line per exchange in index.jsonl.
   */
  async "net.capture"({ dir, stop = false, bodies = true, tab, url_filter, include_existing = false } = {}) {
    const { client } = Core;
    claim(state.capture);
    if (stop || dir === null || dir === "") {
      const cap = state.capture;
      state.capture = null;
      if (cap) {
        await cap.queue;
      }
      return { capturing: false, dir: cap?.dir ?? null, written: cap?.written ?? 0, lastError: cap?.lastError };
    }
    if (dir === undefined) {
      const cap = state.capture;
      if (cap) {
        await cap.queue;
      }
      return cap
        ? { capturing: true, dir: cap.dir, written: cap.written, bodies: cap.bodies, lastError: cap.lastError }
        : { capturing: false };
    }
    if (!PathUtils.isAbsolute(dir)) {
      throw new DeepfoxError("dir must be an absolute path");
    }
    await IOUtils.makeDirectory(dir, { createAncestors: true, ignoreExisting: true });
    // Continue numbering if the folder already holds a capture.
    let count = 0;
    try {
      for (const child of await IOUtils.getChildren(dir)) {
        const m = /(\d{6})\.request$/.exec(child);
        if (m) {
          count = Math.max(count, Number(m[1]));
        }
      }
    } catch (e) {}
    if (state.capture) {
      await state.capture.queue;
    }
    state.capture = {
      client,
      dir,
      bodies: !!bodies,
      tab: tab === undefined || tab === null ? null : Core.resolveTab(tab).id,
      filter: url_filter ? globToRegExp(/^\/.*\/[a-z]*$/.test(url_filter) ? url_filter : `*${url_filter}*`) : null,
      count,
      written: count,
      queue: Promise.resolve(),
    };
    if (include_existing) {
      for (const ex of state.log) {
        if (ex.done) {
          queueCapture(ex);
        }
      }
      await state.capture.queue;
    }
    return { capturing: true, dir, startingAt: count + 1, bodies: !!bodies, written: state.capture.written };
  },

  async "net.har"({ path, ...filter } = {}) {
    const exchanges = selectExchanges(filter).filter(ex => ex.done);
    const har = harOf(exchanges);
    if (!path) {
      throw new DeepfoxError("path is required");
    }
    await IOUtils.makeDirectory(PathUtils.parent(path), { createAncestors: true, ignoreExisting: true });
    await IOUtils.writeJSON(path, har);
    return { path, entries: exchanges.length };
  },

  /**
   * Route traffic through an upstream proxy (Burp, mitmproxy, ZAP, a SOCKS
   * tunnel). scope: "tabs" (page traffic only, default), "all" (also the
   * browser's own background requests) or a tab id.
   */
  "net.proxy"({ url, scope = "tabs", bypass = [], username, password, clear = false } = {}) {
    if (clear || url === null || url === "") {
      claim(state.proxy);
      state.proxy = null;
      allowLocalhostProxy(false);
    } else if (url !== undefined) {
      claim(state.proxy);
      const { info, display } = parseProxy(url, username, password);
      let s = scope;
      if (Core.attached && s === "all") {
        throw new DeepfoxError("this is the user's own Firefox: only your tabs can go through a proxy, not everything");
      }
      if (s !== "tabs" && s !== "all") {
        s = Core.resolveTab(s).id;
      }
      state.proxy = { info, display, client: Core.client, scope: s, bypass: [].concat(bypass).map(b => String(b).toLowerCase()) };
      allowLocalhostProxy(true);
      if (!Core.attached) {
        // Existing keep-alive connections were opened directly; let go of
        // them. (Proxied requests use connections of their own regardless.)
        Services.obs.notifyObservers(null, "net:prune-all-connections");
      }
    }
    return proxyStatus();
  },

  /** Trust a CA (PEM or DER) for TLS interception; stored in the profile. */
  async "net.trust_ca"({ path, pem, der_base64 } = {}) {
    Core.spareUser("a trusted interception certificate would stay in their profile; use another profile_mode");
    let b64 = der_base64;
    if (path) {
      const bytes = await IOUtils.read(path);
      const text = new TextDecoder("utf-8").decode(bytes);
      if (text.includes("-----BEGIN")) {
        pem = text;
      } else {
        const chunks = [];
        for (let i = 0; i < bytes.length; i += 8192) chunks.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 8192)));
        b64 = btoa(chunks.join(""));
      }
    }
    if (pem) {
      const m = /-----BEGIN CERTIFICATE-----([\s\S]+?)-----END CERTIFICATE-----/.exec(pem);
      if (!m) {
        throw new DeepfoxError("no PEM certificate block found");
      }
      b64 = m[1].replace(/\s+/g, "");
    }
    if (!b64) {
      throw new DeepfoxError("pass path, pem or der_base64");
    }
    const certdb = Cc["@mozilla.org/security/x509certdb;1"].getService(Ci.nsIX509CertDB);
    let cert;
    try {
      cert = certdb.addCertFromBase64(b64, "CT,,");
    } catch (e) {
      throw new DeepfoxError(`certificate import failed: ${e.message ?? e}`);
    }
    return {
      trusted: true,
      subject: cert.subjectName,
      issuer: cert.issuerName,
      sha256: cert.sha256Fingerprint,
      notAfter: cert.validity?.notAfterLocalTime,
      note: "Stored in this profile's certificate store with trust for identifying websites.",
    };
  },

  /**
   * Rules applied to every request before it is sent: block URL patterns,
   * add/replace/remove request headers, override the User-Agent.
   * Passing a key replaces that part of the rule set; null clears it.
   */
  "net.rules"({ block, headers, user_agent, clear = false } = {}) {
    claim(state.rules);
    if (clear) {
      state.rules = { block: [], headers: [], userAgent: null };
    }
    state.rules.client = Core.client;
    if (block !== undefined) {
      state.rules.block = (block ?? []).map(globToRegExp);
      state.rules.blockSource = block ?? [];
    }
    if (headers !== undefined) {
      state.rules.headers = [];
      for (const h of Array.isArray(headers) ? headers : Object.entries(headers ?? {}).map(([name, value]) => ({ name, value }))) {
        state.rules.headers.push({ name: h.name, value: h.value ?? null, match: h.url ? globToRegExp(h.url) : null, url: h.url });
      }
    }
    if (user_agent !== undefined) {
      state.rules.userAgent = user_agent || null;
    }
    return {
      block: state.rules.blockSource ?? [],
      headers: state.rules.headers.map(h => ({ name: h.name, value: h.value, url: h.url })),
      user_agent: state.rules.userAgent,
    };
  },

  "net.status"() {
    const cap = state.capture;
    return {
      logged: state.log.length,
      inFlight: state.inFlight.size,
      retainedBodyBytes: state.bodyBytes,
      perBodyLimit: state.bodyLimit,
      includeBackground: state.includeBackground,
      capture: cap ? { dir: cap.dir, written: cap.written, bodies: cap.bodies, tab: cap.tab, lastError: cap.lastError } : null,
      ...proxyStatus(),
      rules: {
        block: state.rules.blockSource ?? [],
        headers: state.rules.headers.map(h => ({ name: h.name, value: h.value, url: h.url })),
        user_agent: state.rules.userAgent,
      },
    };
  },

  "net.configure"({ include_background, body_limit, max_entries } = {}) {
    if (include_background && Core.attached) {
      throw new DeepfoxError("this is the user's own Firefox: only traffic of your tabs is recorded");
    }
    if (include_background !== undefined) {
      state.includeBackground = !!include_background;
    }
    if (body_limit !== undefined) {
      state.bodyLimit = Math.max(0, Number(body_limit));
    }
    if (max_entries !== undefined) {
      state.maxEntries = Math.max(10, Number(max_entries));
    }
    return methods["net.status"]();
  },

  /**
   * Send a hand-built HTTP request through the browser's network stack: the
   * profile's cookies, TLS state, proxy and capture all apply, and no CORS
   * or forbidden-header restriction does.
   */
  async "net.request"({ url, method = "GET", headers = {}, body, body_base64, tab, follow_redirects = true, timeout = 30000, max_body = 20000, anonymous = false, base64 = false } = {}) {
    if (!url) {
      throw new DeepfoxError("url is required");
    }
    let uri;
    try {
      uri = Services.io.newURI(url);
    } catch (e) {
      throw new DeepfoxError(`not a valid URL: ${url}`);
    }
    if (!uri.schemeIs("http") && !uri.schemeIs("https")) {
      throw new DeepfoxError("only http and https URLs can be requested");
    }
    const jar = Core.resolveTab(tab).browser;
    const oa = jar.contentPrincipal?.originAttributes ?? {};
    const channel = lazy.NetUtil.newChannel({
      uri,
      loadingPrincipal: Services.scriptSecurityManager.createContentPrincipal(uri, oa),
      triggeringPrincipal: Core.systemPrincipal,
      securityFlags: Ci.nsILoadInfo.SEC_ALLOW_CROSS_ORIGIN_SEC_CONTEXT_IS_NULL | Ci.nsILoadInfo.SEC_COOKIES_INCLUDE,
      contentPolicyType: Ci.nsIContentPolicy.TYPE_OTHER,
    }).QueryInterface(Ci.nsIHttpChannel);
    const cookieSettings = jar.browsingContext?.currentWindowGlobal?.cookieJarSettings;
    if (cookieSettings) channel.loadInfo.cookieJarSettings = cookieSettings;
    state.ownChannels.set(channel, Core.client);
    // As in Firefox's download pipeline: a system-principal request would
    // otherwise be treated as third-party and lose the site's cookie jar.
    channel.QueryInterface(Ci.nsIHttpChannelInternal).forceAllowThirdPartyCookie = true;
    if (tab !== undefined && tab !== null) {
      const t = Core.resolveTab(tab);
      const oa = t.browser.contentPrincipal?.originAttributes;
      if (oa) {
        channel.loadInfo.originAttributes = { ...channel.loadInfo.originAttributes, userContextId: oa.userContextId, privateBrowsingId: oa.privateBrowsingId };
      }
    }
    channel.loadFlags |= Ci.nsIRequest.LOAD_BYPASS_CACHE | Ci.nsIRequest.INHIBIT_CACHING;
    if (anonymous) {
      channel.loadFlags |= Ci.nsIRequest.LOAD_ANONYMOUS;
    }
    if (!follow_redirects) {
      channel.redirectionLimit = 0;
    }
    let payload = null;
    if (body_base64 !== undefined) {
      payload = atob(body_base64);
    } else if (body !== undefined && body !== null) {
      const bytes = new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body));
      const parts = [];
      for (let i = 0; i < bytes.length; i += 8192) {
        parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + 8192)));
      }
      payload = parts.join("");
    }
    const headerList = Array.isArray(headers) ? headers : Object.entries(headers);
    let contentType = "";
    for (const [name, value] of headerList) {
      if (name.toLowerCase() === "content-type") {
        contentType = String(value);
      }
    }
    if (payload !== null) {
      const stream = Cc["@mozilla.org/io/string-input-stream;1"].createInstance(Ci.nsIStringInputStream);
      stream.setByteStringData(payload);
      channel.QueryInterface(Ci.nsIUploadChannel2).explicitSetUploadStream(
        stream,
        contentType || (typeof body === "object" && body !== null ? "application/json" : "application/x-www-form-urlencoded"),
        payload.length,
        method.toUpperCase(),
        false
      );
    }
    channel.requestMethod = method.toUpperCase();
    for (const [name, value] of headerList) {
      channel.setRequestHeader(name, String(value), false);
    }
    const started = Date.now();
    const result = await Core.withTimeout(
      new Promise(resolve => {
        lazy.NetUtil.asyncFetch(channel, (stream, status, request) => {
          let data = "";
          try {
            const n = stream.available();
            if (n) {
              data = lazy.NetUtil.readInputStreamToString(stream, n);
            }
          } catch (e) {}
          resolve({ data, status, request });
        });
      }),
      timeout,
      `request to ${url}`
    ).catch(e => {
      channel.cancel(Cr.NS_BINDING_ABORTED);
      throw e;
    });
    const http = result.request.QueryInterface(Ci.nsIHttpChannel);
    const out = { ms: Date.now() - started, finalUrl: http.URI.spec };
    let responseHeaders = [];
    try {
      out.status = http.responseStatus;
      out.statusText = http.responseStatusText;
      responseHeaders = headersOf(v => http.visitOriginalResponseHeaders(v));
      out.headers = responseHeaders;
    } catch (e) {
      out.status = null;
    }
    if (!Components.isSuccessCode(result.status) && result.status !== Cr.NS_ERROR_REDIRECT_LOOP) {
      out.error = Core.resultName(result.status);
    }
    let mime = "";
    try {
      mime = http.contentType;
    } catch (e) {}
    out.body = renderBody(result.data, mime, responseHeaders, { max: max_body, forceBase64: base64 });
    let logged = null;
    for (let i = state.log.length - 1; i >= 0; i--) {
      const candidate = state.log[i];
      if (candidate.own && candidate.url === http.URI.spec) {
        logged = candidate;
        break;
      }
    }
    if (logged) {
      out.logId = logged.id;
    }
    return out;
  },
};

/** Proxy, rules and capture are single: one agent at a time can own them. */
function claim(owned) {
  if (Core.attached && owned?.client && owned.client !== Core.client) {
    throw new DeepfoxError("another agent in this Firefox is using that; wait for it, or use a session of your own");
  }
}

/** An agent left the user's Firefox: undo what it set. */
export function reset(client) {
  if (state.proxy?.client === client) {
    state.proxy = null;
    allowLocalhostProxy(false);
  }
  if (state.rules.client === client) {
    state.rules = { block: [], headers: [], userAgent: null };
  }
  if (state.capture?.client === client) {
    state.capture = null;
  }
  state.log = state.log.filter(ex => ex.client !== client);
}

const TOPICS = [
  [onModify, "http-on-modify-request"],
  [onExamine, "http-on-examine-response"],
  [onExamine, "http-on-examine-cached-response"],
  [onExamine, "http-on-examine-merged-response"],
  [onStop, "http-on-stop-request"],
];
const distributor = Cc["@mozilla.org/network/http-activity-distributor;1"].getService(Ci.nsIHttpActivityDistributor);

export function start() {
  if (state.started) {
    return;
  }
  state.started = true;
  if (Core.attached) {
    // The memory is the user's.
    state.bodyBudget = 48 * 1024 * 1024;
  }
  for (const [observer, topic] of TOPICS) {
    Services.obs.addObserver(observer, topic);
  }
  distributor.addObserver(activityObserver);
  pps.registerChannelFilter(proxyFilter, 0);
}

export function stop() {
  state.started = false;
  for (const [observer, topic] of TOPICS) {
    Services.obs.removeObserver(observer, topic);
  }
  distributor.removeObserver(activityObserver);
  pps.unregisterChannelFilter(proxyFilter);
  state.inFlight.clear();
  state.tabActivity.clear();
  state.log = [];
  state.bodyQueue = [];
  state.bodyHead = 0;
  state.bodyBytes = 0;
}

export async function init() {
  if (Core.attached) {
    return;
  }
  start();
  const net = Core.config.network ?? {};
  if (net.proxy) methods["net.proxy"](net.proxy);
  if (net.captureDir) await methods["net.capture"]({ dir: net.captureDir });
}
