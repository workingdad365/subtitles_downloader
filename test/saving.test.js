const assert = require("node:assert/strict");
const { test } = require("node:test");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const Formats = require("../src/shared/formats.js");
const Filename = require("../src/shared/filename.js");
const Platforms = require("../src/shared/platforms.js");
const FolderStore = require("../src/shared/folder-store.js");
const source = (file) => readFileSync(path.join(__dirname, "..", file), "utf8");
const tick = () => new Promise(setImmediate);
const text = "1\n00:00:01,000 --> 00:00:02,000\n한글 자막\n";

test("플랫폼 자막은 변환한 텍스트를 반환하고 브라우저 다운로드를 호출하지 않음", async () => {
  let listener;
  const context = vm.createContext({
    window: { addEventListener() {}, postMessage() {} },
    location: { href: "https://www.youtube.com/watch?v=test" },
    document: { title: "제목 - YouTube" },
    Platforms, FilenameUtils: Filename, SubtitleFormats: Formats, URL,
    setTimeout() {}, clearTimeout() {}, console: { info() {} },
    chrome: { i18n: { getMessage: (key) => key }, runtime: {
      onMessage: { addListener(fn) { listener = fn; } },
      async sendMessage(message) {
        assert.equal(message.type, "PROXY_FETCH");
        return { ok: true, text };
      }
    } }
  });
  vm.runInContext(source("src/content/content-script.js"), context);
  const response = await new Promise((resolve) => listener({ type: "PREPARE_SUBTITLE", track: { url: "https://www.youtube.com/api/timedtext", format: "srt" }, format: "vtt" }, {}, resolve));
  assert.equal(response.ok, true);
  assert.equal(response.filename, "제목.vtt");
  assert.match(response.content, /^WEBVTT/);
  assert.match(response.content, /한글 자막/);
  assert.equal(response.cueCount, 1);
});

test("일반 사이트 감지 자막도 저장 창에 텍스트를 반환", async () => {
  let listener;
  let detected;
  let clicked;
  const windows = [];
  const badges = [];
  const sent = [];
  let updated;
  const event = { addListener() {} };
  const context = vm.createContext({ URL, TextDecoder, AbortController, setTimeout, clearTimeout, console: { info() {} },
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => "text/plain" }, arrayBuffer: async () => new TextEncoder().encode(text).buffer }),
    chrome: {
      action: {
        onClicked: { addListener(fn) { clicked = fn; } },
        setBadgeBackgroundColor() {}, setBadgeTextColor() {},
        async setBadgeText({ tabId, text: value }) { badges.push([tabId, value]); }
      },
      windows: { create(options) { windows.push(options); } },
      runtime: {
        getURL: (url) => `chrome-extension://subtitles/${url}`,
        onMessage: { addListener(fn) { listener = fn; } }, onInstalled: event, onStartup: event,
        sendMessage: async () => {}
      },
      storage: { local: { get: async () => ({}), set: async () => {} } },
      permissions: { contains: async () => true, onAdded: event, onRemoved: event },
      tabs: { get: async () => ({ id: 7, url: "https://example.com/video", title: "제목" }), onUpdated: { addListener(fn) { updated = fn; } }, onRemoved: event,
        async sendMessage(id, message) { sent.push([id, message.type]); } },
      webRequest: { onCompleted: { addListener(fn) { detected = fn; } } }
    }
  });
  context.importScripts = (...scripts) => scripts.forEach((script) => vm.runInContext(source(`src/background/${script}`), context));
  vm.runInContext(source("src/background/service-worker.js"), context);
  await tick();
  clicked({ id: 7 });
  assert.match(windows[0].url, /popup.html\?tabId=7$/);
  detected({ tabId: 7, statusCode: 200, url: "https://cdn.example.com/ko.srt", responseHeaders: [] });
  await tick();
  const state = await new Promise((resolve) => listener({ type: "GET_UNIVERSAL_STATE", tabId: 7 }, {}, resolve));
  assert.equal(state.tracks.length, 1);
  assert.deepEqual(badges.at(-1), [7, "1"]);
  const response = await new Promise((resolve) => listener({ type: "PREPARE_UNIVERSAL_SUBTITLE", tabId: 7, trackId: state.tracks[0].id, format: "srt" }, {}, resolve));
  assert.equal(response.ok, true);
  assert.equal(response.filename, "제목.srt");
  assert.match(response.content, /한글 자막/);
  listener({ type: "STATE_CHANGED", scope: "native", trackCount: 32 }, { tab: { id: 9 } }, () => {});
  assert.deepEqual(badges.at(-1), [9, "32"]);
  updated(9, { url: "https://www.netflix.com/browse" }, { url: "https://www.netflix.com/browse" });
  assert.deepEqual(badges.at(-1), [9, ""]);
  assert.deepEqual(sent.at(-1), [9, "PAGE_CHANGED"]);
});

function directoryHandle(name = "선택한 폴더") {
  return { name, queryPermission: async () => "granted", requestPermission: async () => assert.fail("이미 허용된 폴더의 권한 재요청"),
    entries: () => ({ next: async () => ({ done: true }) }) };
}

function popup({ universal = false, cancel = false, writeError = false, writeGate, storage = {},
  selected = directoryHandle(), loadGate, saveError = false, openPicker = async () => [], connection = { lost: false } } = {}) {
  const elements = new Map();
  const created = [];
  function element() {
    const listeners = new Map();
    return { textContent: "", value: "", children: [], options: [], disabled: false,
      append(...children) { this.children.push(...children); },
      addEventListener(type, fn) { listeners.set(type, fn); },
      click() { if (!this.disabled) return listeners.get("click")?.(); }
    };
  }
  for (const match of source("src/popup/popup.html").matchAll(/id="([^"]+)"([^>]*)/g)) {
    const el = element();
    el.hidden = /\bhidden\b/.test(match[2]);
    elements.set(match[1], el);
  }
  const requests = [];
  const refreshes = [];
  const writes = [];
  const opened = [];
  let picked = 0;
  const track = { id: "track", language: "ko", source: "primary", format: "srt" };
  const context = vm.createContext({
    document: {
      getElementById: (id) => elements.get(id),
      querySelectorAll: (selector) => selector === "button, select" ? [...elements.values(), ...created] : [],
      createElement() { const el = element(); created.push(el); return el; }
    },
    window: {
      addEventListener() {},
      async showDirectoryPicker() {
        picked += 1;
        if (cancel) throw new DOMException("cancel", "AbortError");
        return selected;
      },
      async showOpenFilePicker(options) {
        opened.push(options);
        return openPicker(options);
      }
    },
    location: { search: "?tabId=7" }, URLSearchParams, Intl, AbortController, Platforms, setTimeout() {},
    FolderStore: { ...FolderStore,
      async load() { await loadGate; return storage.directory || null; },
      async save(directory) {
        if (saveError) throw new Error("폴더 설정 저장 실패");
        storage.directory = directory;
      }
    },
    FolderWriter: { async write(directory, filename, content) {
      writes.push({ directory: directory.name, filename, content });
      if (writeError) throw new DOMException("denied", "NotAllowedError");
      await writeGate;
      return "제목 (1).srt";
    } },
    chrome: {
      i18n: { getUILanguage: () => "ko", getMessage: (key, subs) => `${key}${subs ? `:${subs.join(",")}` : ""}` },
      storage: { local: { get: async () => ({ format: "srt" }), set: async () => {} } },
      tabs: {
        async get(id) { assert.equal(id, 7); return { id, url: universal ? "https://example.com/video" : "https://www.youtube.com/watch?v=test" }; },
        async sendMessage(id, message) {
          assert.equal(id, 7);
          if (connection.lost) throw new Error("Could not establish connection");
          if (message.type === "REFRESH") { refreshes.push(message); return { ok: true }; }
          if (message.type === "GET_STATE") return { tracks: [track], videoInfo: { title: refreshes.length ? "제목" : "이전 영상" } };
          requests.push(message);
          return { ok: true, filename: "제목.srt", content: text };
        }
      },
      runtime: {
        getManifest: () => JSON.parse(source("manifest.json")),
        onMessage: { addListener() {} },
        async sendMessage(message) {
          if (message.type === "GET_UNIVERSAL_STATE") return { enabled: true, tracks: [track] };
          requests.push(message);
          return { ok: true, filename: "제목.srt", content: text };
        }
      }
    }
  });
  vm.runInContext(source("src/popup/popup.js"), context);
  return { elements, requests, refreshes, writes, opened, storage, picked: () => picked,
    download: () => elements.get(universal ? "universalTracks" : "tracks").children[0].children[1].click() };
}

test("폴더 선택 취소 시 자막 요청과 파일 쓰기를 실행하지 않음", async () => {
  const fixture = popup({ cancel: true });
  await tick();
  await fixture.download();
  assert.equal(fixture.requests.length, 0);
  assert.equal(fixture.writes.length, 0);
  assert.equal(fixture.elements.get("statusText").textContent, "saveCancelled");
  assert.equal(fixture.elements.get("openFolder").hidden, true);
});

test("네이티브와 범용 자막 모두 선택한 폴더에 저장하고 같은 창에서는 재사용", async () => {
  for (const universal of [false, true]) {
    const fixture = popup({ universal });
    await tick();
    await fixture.download();
    await fixture.download();
    assert.equal(fixture.picked(), 1);
    assert.equal(fixture.writes.length, 2);
    assert.equal(fixture.writes[0].directory, "선택한 폴더");
    assert.equal(fixture.writes[0].content, text);
    assert.equal(fixture.requests[0].type, universal ? "PREPARE_UNIVERSAL_SUBTITLE" : "PREPARE_SUBTITLE");
    assert.equal(fixture.elements.get("statusText").textContent, "downloaded:제목 (1).srt");
    assert.equal(fixture.elements.get("openFolder").hidden, false);
  }
});

test("쓰기 완료 전에는 성공 표시 없이 조작을 잠그고 실패 시 오류 표시", async () => {
  let finish;
  const fixture = popup({ writeGate: new Promise((resolve) => { finish = resolve; }) });
  await tick();
  assert.equal(fixture.elements.get("openFolder").hidden, true);
  const downloading = fixture.download();
  await tick();
  assert.equal(fixture.elements.get("chooseFolder").disabled, true);
  assert.equal(fixture.elements.get("statusText").textContent, "downloading");
  assert.equal(fixture.elements.get("openFolder").hidden, true);
  finish();
  await downloading;
  assert.equal(fixture.elements.get("chooseFolder").disabled, false);
  assert.equal(fixture.elements.get("openFolder").hidden, false);
  const nextDownload = fixture.download();
  assert.equal(fixture.elements.get("openFolder").hidden, true);
  await nextDownload;
  assert.equal(fixture.elements.get("openFolder").hidden, false);
  const failed = popup({ writeError: true });
  await tick();
  await failed.download();
  assert.match(failed.elements.get("statusText").textContent, /errPrefix.*errFolderPermission/);
  assert.equal(failed.elements.get("openFolder").hidden, true);
  assert.equal(failed.elements.get("chooseFolder").disabled, false);
});

test("자막 폴더 열기는 저장한 폴더에서 시작하며 파일 선택과 취소는 저장 상태를 유지", async () => {
  for (const universal of [false, true]) {
    for (const cancel of [false, true]) {
      const selected = directoryHandle();
      const fixture = popup({ universal, selected, async openPicker() {
        if (cancel) throw new DOMException("cancel", "AbortError");
        return [{ name: "다른 파일.txt" }];
      } });
      await tick();
      await fixture.download();
      const opening = fixture.elements.get("openFolder").click();
      // 비동기 작업을 거치기 전에 파일 선택창을 호출하는지 확인함
      assert.equal(fixture.opened.length, 1);
      assert.equal(fixture.opened[0].startIn, selected);
      assert.equal(fixture.opened[0].multiple, false);
      await opening;
      assert.equal(fixture.elements.get("statusText").textContent, "downloaded:제목 (1).srt");
      assert.equal(fixture.elements.get("status").className, "status ok");
      assert.equal(fixture.elements.get("openFolder").hidden, false);
      assert.equal(fixture.elements.get("openFolder").disabled, false);
      assert.equal(fixture.storage.directory, selected);
      assert.equal(fixture.requests.length, 1);
      assert.equal(fixture.writes.length, 1);
      assert.equal(fixture.picked(), 1);
      await fixture.elements.get("chooseFolder").click();
      assert.equal(fixture.elements.get("status").hidden, true);
      assert.equal(fixture.elements.get("openFolder").hidden, true);
      await fixture.elements.get("openFolder").click();
      assert.equal(fixture.opened.length, 1);
    }
  }
});

test("파일 선택창 중복 열기를 막고 실패해도 저장 완료 파일명과 재시도 버튼을 유지", async () => {
  let finish;
  const gate = new Promise((resolve) => { finish = resolve; });
  let fail = true;
  const fixture = popup({ async openPicker() {
    await gate;
    if (fail) throw new DOMException("blocked", "SecurityError");
    return [];
  } });
  await tick();
  await fixture.download();
  const button = fixture.elements.get("openFolder");
  const opening = button.click();
  assert.equal(button.disabled, true);
  assert.equal(fixture.elements.get("chooseFolder").disabled, true);
  await button.click();
  assert.equal(fixture.opened.length, 1);
  finish();
  await opening;
  assert.equal(fixture.elements.get("statusText").textContent, "downloaded:제목 (1).srt\nerrOpenFolder");
  assert.equal(button.hidden, false);
  assert.equal(button.disabled, false);
  assert.equal(fixture.elements.get("chooseFolder").disabled, false);
  fail = false;
  await button.click();
  assert.equal(fixture.opened.length, 2);
  assert.equal(fixture.elements.get("statusText").textContent, "downloaded:제목 (1).srt");
  assert.equal(fixture.elements.get("status").className, "status ok");
  assert.equal(fixture.writes.length, 1);
});

test("창을 다시 열어도 네이티브와 범용 자막은 기억한 폴더에 바로 저장", async () => {
  for (const universal of [false, true]) {
    const first = popup({ universal });
    await tick();
    await first.download();
    assert.equal(first.picked(), 1);
    const reopened = popup({ universal, storage: first.storage });
    await tick();
    assert.equal(reopened.elements.get("folderName").textContent, "selectedFolder:선택한 폴더");
    assert.equal(reopened.elements.get("chooseFolder").textContent, "changeFolder");
    await reopened.download();
    assert.equal(reopened.picked(), 0);
    assert.equal(reopened.writes[0].directory, "선택한 폴더");
  }
});

test("기억한 폴더의 권한 거부 시 요청을 중단하고 재허용 시 같은 폴더 사용", async () => {
  const directory = directoryHandle();
  let permission = "denied";
  let requested = 0;
  directory.queryPermission = async () => "prompt";
  directory.requestPermission = async () => { requested += 1; return permission; };
  const fixture = popup({ storage: { directory } });
  await tick();
  await fixture.download();
  assert.equal(requested, 1);
  assert.equal(fixture.requests.length, 0);
  assert.equal(fixture.writes.length, 0);
  assert.equal(fixture.elements.get("statusText").textContent, "errPrefix errFolderPermission");
  assert.equal(fixture.storage.directory, directory);
  permission = "granted";
  await fixture.download();
  assert.equal(requested, 2);
  assert.equal(fixture.picked(), 0);
  assert.equal(fixture.writes.length, 1);
});

test("폴더 변경 성공은 다음 창에 반영하고 취소나 설정 저장 실패는 기존 폴더 유지", async () => {
  for (const options of [{}, { cancel: true }, { saveError: true }]) {
    const original = directoryHandle("이전 폴더");
    const selected = directoryHandle("변경한 폴더");
    const fixture = popup({ ...options, storage: { directory: original }, selected });
    await tick();
    await fixture.elements.get("chooseFolder").click();
    const expected = options.cancel || options.saveError ? original : selected;
    assert.equal(fixture.storage.directory, expected);
    assert.equal(fixture.elements.get("folderName").textContent, `selectedFolder:${expected.name}`);
    assert.equal(fixture.requests.length, 0);
    await fixture.download();
    assert.equal(fixture.writes[0].directory, expected.name);
    assert.equal(fixture.picked(), 1);
    const reopened = popup({ storage: fixture.storage });
    await tick();
    assert.equal(reopened.elements.get("folderName").textContent, `selectedFolder:${expected.name}`);
  }
});

test("삭제된 저장 폴더는 다시 선택하며 취소하면 자막을 요청하지 않음", async () => {
  for (const cancel of [false, true]) {
    const directory = directoryHandle();
    directory.entries = () => ({ async next() { throw new DOMException("삭제된 폴더", "NotFoundError"); } });
    const fixture = popup({ storage: { directory }, cancel });
    await tick();
    await fixture.download();
    assert.equal(fixture.picked(), 1);
    assert.equal(fixture.requests.length, cancel ? 0 : 1);
    assert.equal(fixture.writes.length, cancel ? 0 : 1);
  }
});

test("폴더 복원이 끝난 뒤에만 저장 창의 조작을 허용", async () => {
  let restore;
  const fixture = popup({ loadGate: new Promise((resolve) => { restore = resolve; }) });
  await tick();
  assert.equal(fixture.elements.get("chooseFolder").disabled, true);
  await fixture.elements.get("chooseFolder").click();
  assert.equal(fixture.picked(), 0);
  restore();
  await tick();
  assert.equal(fixture.elements.get("chooseFolder").disabled, false);
  await fixture.download();
  assert.equal(fixture.writes.length, 1);
});

test("저장 창을 열면 자동으로 새로고침하여 이전 영상 정보를 표시하지 않음", async () => {
  const fixture = popup();
  await tick();
  assert.equal(fixture.refreshes.length, 1);
  assert.equal(fixture.elements.get("videoTitle").textContent, "제목");
  await fixture.elements.get("refresh").click();
  assert.equal(fixture.refreshes.length, 2);
  const universal = popup({ universal: true });
  await tick();
  assert.equal(universal.refreshes.length, 0);
});

test("저장 상태 영역은 자막 트랙 위에 배치", () => {
  const html = source("src/popup/popup.html");
  assert.ok(html.indexOf('id="status"') < html.indexOf('id="tracksSection"'));
});

test("Netflix 재요청은 기억한 영상보다 현재 주소의 영상을 우선", async () => {
  let request;
  const posts = [];
  const location = { pathname: "/watch/100" };
  const player = { getTimedTextTrackList: () => [{ bcp47: "ko", displayName: "한국어" }], getTimedTextTrack: () => ({ bcp47: "ko" }) };
  const api = {
    videoPlayer: { getAllPlayerSessionIds: () => ["watch-1"], getVideoPlayerBySessionId: () => player },
    getVideoMetadataByVideoId: (id) => ({ getCurrentVideo: () => ({ getTitle: () => `영화 ${id}` }) })
  };
  const context = vm.createContext({
    location, setTimeout() {}, clearTimeout() {},
    window: {
      netflix: { appContext: { state: { playerApp: { getAPI: () => api } } } },
      __subtitlesDownloader__: {
        hookJsonParse() {}, hookFetch() {}, hookXhr() {}, log() {}, sleep: async () => {},
        post: (type, payload) => posts.push({ type, payload }),
        reply: (id, type, payload) => posts.push({ type, payload }),
        onRequest(fn) { request = fn; }
      }
    }
  });
  vm.runInContext(source("src/injectors/netflix.js"), context);
  for (const id of ["100", "200"]) {
    location.pathname = `/watch/${id}`;
    posts.length = 0;
    await request("REQUEST_TRACKS", {});
    await tick();
    assert.ok(posts.length >= 2);
    assert.ok(posts.every((p) => p.payload.videoId === id));
    assert.equal(posts[0].payload.title, `영화 ${id}`);
    posts.length = 0;
    await request("NETFLIX_ACTIVE_TRACK", {}, "r");
    assert.equal(posts[0].payload.videoId, id);
  }
});

test("Netflix 영상이 바뀌면 이전 영상의 트랙과 자막 URL을 사용하지 않음", async () => {
  let listener;
  let onPage;
  let activeId = "100";
  const fetched = [];
  const window = { addEventListener(type, fn) { onPage = fn; } };
  const page = (type, payload, requestId) => onPage({ source: window, data: { ns: "subtitles_downloader", dir: "page", type, payload, requestId } });
  window.postMessage = (message) => {
    if (message.type === "NETFLIX_ACTIVE_TRACK") page(message.type, { videoId: activeId, trackKey: "ko||" }, message.requestId);
  };
  const context = vm.createContext({
    window, location: { href: "https://www.netflix.com/watch/100" }, document: { title: "Netflix" },
    Platforms, FilenameUtils: Filename, SubtitleFormats: Formats, URL, setTimeout() {}, clearTimeout() {}, console: { info() {} },
    chrome: { i18n: { getMessage: (key) => key }, runtime: {
      onMessage: { addListener(fn) { listener = fn; } },
      async sendMessage(message) {
        if (message.type === "PROXY_FETCH") fetched.push(message.url);
        return { ok: true, text };
      }
    } }
  });
  vm.runInContext(source("src/content/content-script.js"), context);
  const send = (message) => new Promise((resolve) => listener(message, {}, resolve));
  const track = { trackKey: "ko||", language: "ko", url: null };
  page("VIDEO_INFO", { videoId: "100", title: "A" });
  page("TRACKS", { videoId: "100", tracks: [track] });
  await send({ type: "NETFLIX_SUBTITLE_REQUEST", url: "https://a.nflxvideo.net/?o=1" });
  await tick();
  activeId = "200";
  page("VIDEO_INFO", { videoId: "200", title: "B" });
  assert.equal((await send({ type: "GET_STATE" })).tracks.length, 0);
  await send({ type: "NETFLIX_SUBTITLE_REQUEST", url: "https://b.nflxvideo.net/?o=2" });
  await tick();
  page("TRACKS", { videoId: "200", tracks: [track] });
  const response = await send({ type: "PREPARE_SUBTITLE", track, format: "srt" });
  assert.equal(response.filename, "B.srt");
  assert.deepEqual(fetched, ["https://b.nflxvideo.net/?o=2"]);
});

test("페이지 연결이 끊기면 영상 미감지 대신 탭 새로고침을 안내하고 복구 시 목록을 표시", async () => {
  const connection = { lost: true };
  const fixture = popup({ connection });
  await tick();
  assert.equal(fixture.elements.get("videoTitle").textContent, "errContentScript");
  assert.equal(fixture.elements.get("tracksSection").hidden, true);
  connection.lost = false;
  await fixture.elements.get("refresh").click();
  assert.equal(fixture.elements.get("videoTitle").textContent, "제목");
  assert.equal(fixture.elements.get("tracksSection").hidden, false);
});

test("아이콘 배지는 현재 재생 페이지의 트랙만 집계", async () => {
  const uuid = (n) => String(n).repeat(8) + "-1111-1111-1111-111111111111";
  for (const [host, a, b, home] of [
    ["https://www.netflix.com", ["/watch/100", "100"], ["/watch/200", "200"], "/browse"],
    ["https://www.youtube.com", ["/watch?v=aaa", "aaa"], ["/shorts/bbb", "bbb"], "/"],
    ["https://www.disneyplus.com", ["/ko-kr/play/" + uuid(1), uuid(1)], ["/ko-kr/play/" + uuid(2), uuid(2)], "/home"]
  ]) {
    let onPage;
    let listener;
    const counts = [];
    const posted = [];
    const location = { href: host + a[0] };
    const window = { addEventListener(type, fn) { onPage = fn; }, postMessage(message) { posted.push(message.type); } };
    const timers = [];
    const context = vm.createContext({ window, location, document: { title: "" }, Platforms, URL, console: { info() {} },
      setTimeout(fn) { timers.push(fn); }, clearTimeout() {},
      chrome: { i18n: {}, runtime: { onMessage: { addListener(fn) { listener = fn; } },
        async sendMessage(message) { if (message.type === "STATE_CHANGED") counts.push(message.trackCount); } } } });
    vm.runInContext(source("src/content/content-script.js"), context);
    timers.length = 0;
    const tracks = (videoId, count) => onPage({ source: window, data: { ns: "subtitles_downloader", dir: "page", type: "TRACKS", payload: { videoId, tracks: Array(count).fill({}) } } });
    const move = (path) => { location.href = host + path; listener({ type: "PAGE_CHANGED" }, {}, () => {}); };
    tracks(a[1], 3);
    assert.equal(counts.at(-1), 3);
    move(b[0]);
    assert.equal(counts.at(-1), 0);
    timers.forEach((fn) => fn());
    assert.equal(posted.includes("REQUEST_TRACKS"), host.includes("netflix"));
    tracks(b[1], 5);
    assert.equal(counts.at(-1), 5);
    move(home);
    assert.equal(counts.at(-1), 0);
    if (!host.includes("disney")) continue;
    tracks("/home", 4);
    assert.equal(counts.at(-1), 0);
    move("/play/" + uuid(3));
    assert.equal(counts.at(-1), 4);
  }
});
