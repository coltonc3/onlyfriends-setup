// ==UserScript==
// @name         OnlyFriends
// @description  Your close friends' posts and stories on instagram.com, and nothing else. The list stays on this phone.
// @version      1.0.0
// @match        https://www.instagram.com/*
// @match        https://instagram.com/*
// @match        https://coltonc3.github.io/onlyfriends-setup/*
// @run-at       document-start
// @inject-into  content
// @noframes
// @grant        GM.getValue
// @grant        GM.setValue
// @updateURL    https://coltonc3.github.io/onlyfriends-setup/onlyfriends.meta.js
// @downloadURL  https://coltonc3.github.io/onlyfriends-setup/onlyfriends.user.js
// ==/UserScript==

(function () {
"use strict";
if (globalThis.__onlyfriendsExt) return; // already running on this page
if (!/(^|\.)instagram\.com$/.test(location.hostname)) {
  // The setup page: only tell it that the install worked.
  document.documentElement.setAttribute("data-onlyfriends-installed", "1.0.0");
  return;
}
// Safari on a phone without our own app: the free Userscripts app runs the shared scripts, and this
// stands in for the parts of the WebExtension API they use, on top of GM.getValue/GM.setValue.
// Userscripts' own `browser` object is visible here, so ours goes under a name of its own.
const listeners = [];
const copy = (v) => (v === undefined ? undefined : JSON.parse(JSON.stringify(v)));
const read = async (key, fallback) => {
  const v = await GM.getValue(key);
  return v === undefined || v === null ? copy(fallback) : v;
};
globalThis.__onlyfriendsExt = {
  storage: {
    local: {
      // Errors are passed on: treating a failed read as "no friends yet" could overwrite the list.
      async get(defaults) {
        const keys = Object.keys(defaults || {});
        const values = await Promise.all(keys.map((k) => read(k, defaults[k])));
        return Object.fromEntries(keys.map((k, i) => [k, values[i]]));
      },
      async set(patch) {
        const changes = {};
        for (const [k, v] of Object.entries(patch)) {
          changes[k] = { oldValue: await read(k), newValue: copy(v) };
          await GM.setValue(k, copy(v));
        }
        for (const fn of listeners.slice()) {
          try { fn(changes, "local"); } catch (e) { console.error(e); }
        }
      },
    },
    onChanged: { addListener: (fn) => listeners.push(fn) },
  },
  runtime: { onMessage: { addListener() {} } }, // no popup
};

// OnlyFriends filter logic: decides which parts of instagram.com belong to chosen friends.
// Pure DOM functions, no extension APIs, so it runs in the content script and in the Node tests.
(function (root) {
  "use strict";

  const USERNAME_RE = /^[A-Za-z0-9._]{1,30}$/; // same rule as the OnlyFriends app (common.py)
  // First path segments that are Instagram pages, not usernames.
  const RESERVED = new Set([
    "", "accounts", "about", "api", "challenge", "direct", "explore", "legal", "p", "reel", "reels",
    "stories", "tv", "web", "emails", "developer", "privacy", "terms", "session", "notifications",
    "your_activity", "nametag", "create", "graphql", "lite", "help", "static", "data", "ar",
  ]);
  const HIDE_ATTR = "data-onlyfriends-hidden";

  // "@Alice", "alice", "https://www.instagram.com/alice/?hl=en" -> "alice" (or null if invalid).
  function normalizeUsername(input) {
    let name = String(input || "").trim();
    if (!name) return null;
    if (/instagram\.com\//i.test(name)) {
      try {
        const url = new URL(/^https?:/i.test(name) ? name : "https://" + name);
        name = url.pathname.split("/").filter(Boolean)[0] || "";
      } catch (_) {
        return null;
      }
    }
    name = name.replace(/^@/, "").replace(/\/+$/, "").toLowerCase();
    if (!USERNAME_RE.test(name) || RESERVED.has(name)) return null;
    return name;
  }

  // Split a pasted list ("alice, @bob\ncarol") into valid and invalid entries.
  function parseUsernames(text) {
    const valid = [], invalid = [];
    for (const part of String(text || "").split(/[\s,;]+/)) {
      if (!part) continue;
      const name = normalizeUsername(part);
      if (name) { if (!valid.includes(name)) valid.push(name); } else invalid.push(part);
    }
    return { valid, invalid };
  }

  // "/alice/" or "https://www.instagram.com/alice/" -> "alice"; post, reel and app links -> null.
  function usernameFromHref(href) {
    if (!href) return null;
    let path = href;
    if (/^https?:/i.test(href)) {
      try {
        const url = new URL(href);
        if (!/(^|\.)instagram\.com$/i.test(url.hostname)) return null;
        path = url.pathname;
      } catch (_) {
        return null;
      }
    }
    const m = /^\/([A-Za-z0-9._]{1,30})\/?$/.exec(path.split(/[?#]/)[0]);
    if (!m) return null;
    const name = m[1].toLowerCase();
    return RESERVED.has(name) ? null : name;
  }

  // "/stories/alice/3456/" -> "alice"; highlights and the feed -> null.
  function storyViewerUser(pathname) {
    const m = /^\/stories\/([A-Za-z0-9._]{1,30})(?:\/|$)/.exec(pathname || "");
    if (!m || m[1].toLowerCase() === "highlights") return null;
    return m[1].toLowerCase();
  }

  // "/alice/" (a profile page) -> "alice".
  function profilePageUser(pathname) {
    return usernameFromHref(pathname || "");
  }

  // The accounts that posted an <article>. Collab posts name several accounts in the header,
  // so this returns every username linked there; without a header, the first profile link wins
  // (caption @mentions come later in the article and must not count).
  function postAuthors(article) {
    const header = article.querySelector("header");
    const links = Array.from((header || article).querySelectorAll("a[href]"));
    const names = [];
    for (const a of links) {
      const name = usernameFromHref(a.getAttribute("href"));
      if (name && !names.includes(name)) names.push(name);
      if (!header && names.length) break;
    }
    return names;
  }

  const PIC_ALT_RE = /^(.+?)['’]s profile picture$/i;
  const STORY_LABEL_RES = [
    /story by ([A-Za-z0-9._]{1,30})/i,
    /^([A-Za-z0-9._]{1,30})['’]s (?:story|stories)/i,
    /^([A-Za-z0-9._]{1,30})['’]s profile picture/i,
  ];

  // The username behind one story-tray entry, or "" for the signed-in user's own "Your story".
  function storyItemUser(item) {
    const label = [item.getAttribute("aria-label") || ""]
      .concat(Array.from(item.querySelectorAll("[aria-label]"), (el) => el.getAttribute("aria-label")))
      .join(" | ");
    if (/your story/i.test(label) || /\byour story\b/i.test(item.textContent || "")) return "";
    for (const re of STORY_LABEL_RES) {
      for (const part of label.split(" | ")) {
        const m = re.exec(part.trim());
        if (m) return m[1].toLowerCase();
      }
    }
    for (const img of item.querySelectorAll("img[alt]")) {
      const m = PIC_ALT_RE.exec(img.getAttribute("alt"));
      if (m && USERNAME_RE.test(m[1])) return m[1].toLowerCase();
    }
    const link = item.querySelector("a[href^='/stories/']");
    if (link) return storyViewerUser(link.getAttribute("href"));
    // Last resort: the caption under the avatar is the username.
    for (const el of item.querySelectorAll("span, div")) {
      const text = (el.textContent || "").trim();
      if (el.children.length === 0 && USERNAME_RE.test(text)) return text.toLowerCase();
    }
    return null;
  }

  // The "Story by X" bubbles of Instagram's own story row (outside posts).
  function storyButtons(doc) {
    return Array.from(doc.querySelectorAll("[aria-label^='Story by' i]")).filter((el) => !el.closest("article, #onlyfriends-home, #onlyfriends-stories"));
  }

  function commonAncestor(a, b) {
    const up = new Set();
    for (let p = a; p; p = p.parentElement) up.add(p);
    for (let p = b; p; p = p.parentElement) if (up.has(p)) return p;
    return null;
  }

  // The element that directly holds the story bubbles: a <ul> on desktop, a scrolling <div> on phones.
  function storyRowList(doc) {
    const buttons = storyButtons(doc);
    if (buttons.length < 2) return buttons.length ? buttons[0].parentElement : null;
    return buttons.reduce((a, b) => (a && commonAncestor(a, b)) || null);
  }

  // Instagram's whole story row block (bubbles plus its arrows), grown out from the bubbles' list
  // until the next step up would also hold posts. Same shape on the desktop and phone layouts.
  function nativeStoryTray(doc) {
    let tray = storyRowList(doc);
    if (!tray) return null;
    // Before Instagram has drawn any post (Safari runs us that early), "until it holds posts" would
    // climb to the block holding the whole page, so then only plain wrappers are climbed.
    const noPosts = !doc.querySelector("article");
    while (tray.parentElement && tray.parentElement.tagName !== "MAIN" && tray.parentElement !== doc.body
      && !tray.parentElement.querySelector("article")
      && !(noPosts && tray.parentElement.children.length > 1)) tray = tray.parentElement;
    return tray;
  }

  // Everyone with a story, from Instagram's reels_tray response: [{username, avatar, unseen}].
  // Instagram only draws ~12 bubbles at a time, so the row itself can't tell us who has a story.
  function storiesFromTray(json) {
    const out = [];
    for (const t of (json && json.tray) || []) {
      const u = t && t.user;
      const name = u && normalizeUsername(u.username);
      if (!name || out.some((s) => s.username === name)) continue;
      const latest = Number(t.latest_reel_media) || 0;
      const seen = Number(t.seen) || 0;
      out.push({ username: name, avatar: u.profile_pic_url || null, unseen: latest > seen, latest: latest * 1000 });
    }
    return out;
  }

  // ---- A friend's own posts (what their profile shows), via Instagram's web GraphQL ---------------
  // The home feed is ranked and mostly not friends (52 posts checked live: none from 25 friends), so
  // the friends feed is built from each friend's profile, the way the OnlyFriends app does it.
  const TIMELINE_QUERY = "PolarisProfilePostsQuery";
  const TIMELINE_DOC_ID = "40778511785128035"; // Instagram web's profile-posts query (Dec 2026)
  const FEED_DAYS = 90; // same window as the app (RETENTION_DAYS)
  const MAX_POSTS = 12; // per friend, same as the app
  const STORY_MS = 24 * 3600 * 1000;

  function timelineVariables(username) {
    const pv = (name, on) => ["__relay_internal__pv__Polaris" + name + "relayprovider", on];
    return Object.assign({
      data: { count: MAX_POSTS, include_reel_media_seen_timestamp: true, include_relationship_info: true,
        latest_besties_reel_media: true, latest_reel_media: true },
      username,
    }, Object.fromEntries([
      pv("ProductTagIndicatorEnabled", true), pv("LinksInMediaEnabled", true), pv("MultiCaptionCarouselEnabled", true),
      pv("ShortDramaEnabled", true), pv("FeaturesViewCountEnabled", true), pv("SEOIsCrawler", false),
      pv("ThreadsStyleCommentsEnabled", false), pv("ReelsRecoDebugOverlayEnabled", false), pv("IsMobileWeb", false),
    ]));
  }

  // The page's own request tokens (fb_dtsg, lsd), from the JSON Instagram embeds in its scripts.
  function pageTokens(text) {
    const dtsg = /"DTSGInitialData",\[\],\{"token":"([^"]+)"/.exec(text || "");
    const lsd = /"LSD",\[\],\{"token":"([^"]+)"/.exec(text || "");
    return dtsg && lsd ? { dtsg: dtsg[1], lsd: lsd[1] } : null;
  }

  function bestImage(node) {
    const c = node && node.image_versions2 && node.image_versions2.candidates;
    if (!c || !c.length) return node && node.display_uri || null;
    // Largest that isn't absurdly big for a phone screen.
    const sorted = c.slice().sort((a, b) => (b.width || 0) - (a.width || 0));
    return (sorted.find((x) => (x.width || 0) <= 1080) || sorted[0]).url;
  }

  function mediaOf(node) {
    const video = node.video_versions && node.video_versions[0];
    return video
      ? { kind: "video", url: video.url, poster: bestImage(node) }
      : { kind: "image", url: bestImage(node) };
  }

  // One PolarisProfilePostsQuery answer -> { ok, error, posts, latestReel, seenReel, avatar }.
  function parseTimeline(json, username) {
    const conn = json && json.data && json.data.xdt_api__v1__feed__user_timeline_graphql_connection;
    if (!conn) {
      const err = json && json.errors && json.errors[0];
      return { ok: false, error: (err && (err.message || err.summary)) || "no data", posts: [] };
    }
    const nodes = (conn.edges || []).map((e) => e && e.node).filter((n) => n && n.code);
    const owner = (nodes[0] && nodes[0].user) || {};
    const posts = nodes.map((n) => ({
      code: n.code,
      username: String((n.user && n.user.username) || username || "").toLowerCase(),
      at: (Number(n.taken_at) || 0) * 1000,
      caption: (n.caption && n.caption.text) || "",
      likes: Number(n.like_count) || 0,
      comments: Number(n.comment_count) || 0,
      media: (n.carousel_media && n.carousel_media.length ? n.carousel_media : [n]).map(mediaOf).filter((m) => m.url),
    })).filter((p) => p.media.length);
    return {
      ok: true,
      posts,
      latestReel: (Number(owner.latest_reel_media) || 0) * 1000,
      seenReel: (Number(owner.reel_media_seen_timestamp) || 0) * 1000,
      avatar: owner.profile_pic_url || null,
    };
  }

  // Friends' posts from the last FEED_DAYS days, newest first (pinned old posts sort into place),
  // at most MAX_POSTS per friend, each post once even if two friends are on it.
  function friendsFeed(byUser, state, now) {
    const visible = makeVisible(state);
    const since = (now || Date.now()) - FEED_DAYS * 24 * 3600 * 1000;
    const seen = new Set();
    const out = [];
    for (const [name, entry] of Object.entries(byUser || {})) {
      if (!visible(name) || !entry || !entry.posts) continue;
      entry.posts.filter((p) => p.at >= since).sort((a, b) => b.at - a.at).slice(0, MAX_POSTS).forEach((p) => {
        if (seen.has(p.code)) return;
        seen.add(p.code);
        out.push(Object.assign({ avatar: entry.avatar || null }, p));
      });
    }
    return out.sort((a, b) => b.at - a.at);
  }

  // Friends with a live story: Instagram's story list plus each friend's own "latest story" time
  // (the story list leaves some people out: seen live for a friend with three stories up).
  function friendsStories(byUser, tray, state, now) {
    const visible = makeVisible(state);
    const t = now || Date.now();
    const out = new Map();
    for (const s of tray || []) {
      if (visible(s.username)) out.set(s.username, { username: s.username, avatar: s.avatar, unseen: s.unseen, latest: s.latest || t });
    }
    for (const [name, e] of Object.entries(byUser || {})) {
      if (!visible(name) || !e || out.has(name) || !(e.latestReel > t - STORY_MS)) continue;
      out.set(name, { username: name, avatar: e.avatar || null, unseen: !(e.seenReel >= e.latestReel), latest: e.latestReel });
    }
    // Unseen first, then newest.
    return Array.from(out.values()).sort((a, b) => (b.unseen - a.unseen) || (b.latest - a.latest));
  }

  // Instagram's own feed column (posts plus its "loading more" spinner), from the posts up to just
  // below the block that also holds the story row. Hiding it also stops it loading more pages.
  function nativeFeed(doc) {
    const articles = Array.from(doc.querySelectorAll("article")).filter((a) => !a.closest("#onlyfriends-home"));
    if (!articles.length) return null;
    let el = articles.reduce((a, b) => (a && commonAncestor(a, b)) || null);
    if (!el) return null;
    if (el.tagName === "ARTICLE") el = el.parentElement;
    while (el.parentElement && el.parentElement.tagName !== "MAIN" && el.parentElement !== doc.body
      && !el.parentElement.querySelector("[aria-label^='Story by' i], #onlyfriends-home")) el = el.parentElement;
    return el;
  }

  // Story-row entries. With "Story by" labels (current Instagram, desktop and phone) they are the
  // children of the bubbles' list; otherwise list items in the main column that show a profile
  // picture and open a story, outside any post and outside navigation.
  function storyTrayItems(doc) {
    const list = storyButtons(doc).length ? storyRowList(doc) : null;
    if (list) {
      return Array.from(list.children).filter((el) =>
        el.matches("[aria-label^='Story by' i]") || el.querySelector("[aria-label^='Story by' i]")
        || /your story/i.test(el.textContent || ""));
    }
    const scope = doc.querySelector("main") || doc.body;
    if (!scope) return [];
    const items = [];
    for (const li of scope.querySelectorAll("li")) {
      if (li.closest("article, nav, header, footer")) continue;
      const opener = li.querySelector("button, [role='button'], [role='menuitem'], a[href^='/stories/']");
      const pic = li.querySelector("img[alt], canvas");
      if (opener && pic && li.querySelector("li") === null) items.push(li);
    }
    return items;
  }

  function avatarFor(scope, username) {
    for (const img of scope.querySelectorAll("img[alt]")) {
      const m = PIC_ALT_RE.exec(img.getAttribute("alt"));
      if (m && m[1].toLowerCase() === username && img.getAttribute("src")) return img.getAttribute("src");
    }
    return null;
  }

  function makeVisible(state) {
    const friends = new Set((state.friends || []).map((f) => f.toLowerCase()));
    const only = state.onlyUser ? state.onlyUser.toLowerCase() : null;
    return (name) => (only ? name === only : friends.has(name));
  }

  function setHidden(el, hidden) {
    if (hidden) {
      if (!el.hasAttribute(HIDE_ATTR)) el.setAttribute(HIDE_ATTR, "");
    } else if (el.hasAttribute(HIDE_ATTR)) {
      el.removeAttribute(HIDE_ATTR);
    }
  }

  // Hide every post and story-tray entry that isn't from a chosen friend. Idempotent: run it again
  // after Instagram adds content. Returns counts plus what was seen of the friends (for the popup).
  function applyFilter(doc, state) {
    const stats = { posts: 0, hiddenPosts: 0, stories: 0, hiddenStories: 0, seen: {} };
    const enabled = state.enabled !== false;
    const visible = makeVisible(state);
    const note = (name, scope, key) => {
      const s = stats.seen[name] || (stats.seen[name] = { posts: 0, story: false, avatar: null });
      if (key === "posts") s.posts += 1; else s.story = true;
      s.avatar = s.avatar || avatarFor(scope, name);
    };

    for (const article of doc.querySelectorAll("article")) {
      const authors = postAuthors(article);
      if (!authors.length) continue; // not loaded yet; checked again on the next mutation
      const show = !enabled || authors.some(visible);
      setHidden(article, !show);
      if (show) stats.posts += 1; else stats.hiddenPosts += 1;
      authors.filter(visible).forEach((name) => note(name, article, "posts"));
    }

    // With the full story list from Instagram (state.storyRow), the content script draws its own
    // friends-only row, so Instagram's partial row is hidden as a whole.
    const tray = state.storyRow ? nativeStoryTray(doc) : null;
    if (tray && enabled) {
      setHidden(tray, true);
      return stats;
    }
    for (const item of storyTrayItems(doc)) {
      const name = storyItemUser(item);
      if (name === null) continue;
      const show = !enabled || (name !== "" && visible(name));
      setHidden(item, !show);
      if (show) stats.stories += 1; else stats.hiddenStories += 1;
      if (name && visible(name)) note(name, item, "story");
    }
    return stats;
  }

  function clearFilter(doc) {
    doc.querySelectorAll("[" + HIDE_ATTR + "]").forEach((el) => el.removeAttribute(HIDE_ATTR));
  }

  // In the full-screen story viewer: should this account's story be skipped?
  function shouldSkipStory(pathname, state) {
    if (state.enabled === false) return false;
    const user = storyViewerUser(pathname);
    return user !== null && !makeVisible(state)(user);
  }

  // The viewer's "next" control.
  function storyNextButton(doc) {
    const el = doc.querySelector("[aria-label='Next'], [aria-label='Next story'], [aria-label='next']");
    return el ? el.closest("button, [role='button']") || el : null;
  }

  // The viewer's close (X) control.
  function storyCloseButton(doc) {
    const el = doc.querySelector("[aria-label='Close']");
    return el ? el.closest("button, [role='button']") || el : null;
  }

  // One friend list per Instagram account. The signed-in account's list sits in the usual keys
  // (friends, onlyUser, cache, seen); the others wait under accounts[<ds_user_id>]. Returns the
  // storage patch for signing in as `me`, or null when nothing changes. A list saved before
  // accounts were tracked belongs to whoever signs in first.
  const ACCOUNT_KEYS = { friends: [], onlyUser: null, cache: {}, seen: {} };
  function switchAccount(saved, me) {
    if (!me) return null;
    const owner = saved.owner;
    if (!owner) return { owner: me };
    if (owner === me) return null;
    const accounts = Object.assign({}, saved.accounts || {});
    const stash = {};
    for (const [k, empty] of Object.entries(ACCOUNT_KEYS)) stash[k] = saved[k] === undefined ? empty : saved[k];
    accounts[owner] = stash;
    const next = accounts[me] || {};
    delete accounts[me];
    const patch = { owner: me };
    for (const [k, empty] of Object.entries(ACCOUNT_KEYS)) patch[k] = next[k] === undefined ? JSON.parse(JSON.stringify(empty)) : next[k];
    patch.accounts = accounts;
    return patch;
  }

  const api = {
    USERNAME_RE, HIDE_ATTR, normalizeUsername, parseUsernames, usernameFromHref, storyViewerUser,
    profilePageUser, postAuthors, storyItemUser, storyTrayItems, storyButtons, nativeStoryTray,
    storiesFromTray, applyFilter, clearFilter, TIMELINE_QUERY, TIMELINE_DOC_ID, FEED_DAYS, MAX_POSTS,
    timelineVariables, pageTokens, parseTimeline, friendsFeed, friendsStories, nativeFeed,
    shouldSkipStory, storyNextButton, storyCloseButton, switchAccount,
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.OnlyFriends = api;
})(typeof globalThis !== "undefined" ? globalThis : this);

// OnlyFriends home screen drawn inside instagram.com: the friends-only stories row, the friends feed
// (same cards as the OnlyFriends app), and the friend picker used for onboarding and editing.
// DOM only; content.js owns the data and passes callbacks.
(function (root) {
  "use strict";

  const PAGE = 20; // posts drawn per "Show more"

  const CSS = `
  #onlyfriends-home { --of-bg: var(--ig-primary-background, #000); --of-fg: var(--ig-primary-text, #f5f5f5);
    --of-dim: var(--ig-secondary-text, #8e8e8e); --of-line: var(--ig-separator, #262626); --of-blue: #0095f6;
    width: 100%; max-width: 470px; margin: 0 auto; color: var(--of-fg); background: var(--of-bg);
    font: 14px -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", sans-serif; -webkit-font-smoothing: antialiased; }
  #onlyfriends-home * { box-sizing: border-box; }
  #onlyfriends-home button { font: inherit; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; }
  #onlyfriends-home a { color: inherit; text-decoration: none; }
  #onlyfriends-home [hidden] { display: none !important; }
  .of-bar { display: flex; align-items: center; gap: 10px; padding: 10px 12px 6px; }
  .of-bar .of-title { font-weight: 700; font-size: 16px; display: flex; align-items: center; gap: 8px; min-width: 0; }
  .of-bar .of-title span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .of-dot { width: 12px; height: 12px; border-radius: 50%; flex: 0 0 auto;
    background: conic-gradient(from 180deg, #feda75, #fa7e1e, #d62976, #962fbf, #4f5bd5, #feda75); }
  .of-bar .of-sub { color: var(--of-dim); font-size: 12px; margin-left: auto; white-space: nowrap; }
  .of-bar .of-link { color: var(--of-blue); font-weight: 600; white-space: nowrap; }
  #onlyfriends-stories { display: flex; gap: 14px; overflow-x: auto; padding: 8px 12px 10px; scrollbar-width: none;
    border-bottom: 1px solid var(--of-line); font-size: 12px; }
  #onlyfriends-stories::-webkit-scrollbar { display: none; }
  .of-story { flex: 0 0 auto; width: 70px; display: flex; flex-direction: column; align-items: center; gap: 5px; }
  .of-ring { width: 64px; height: 64px; border-radius: 50%; padding: 3px;
    background: conic-gradient(from 180deg, #feda75, #fa7e1e, #d62976, #962fbf, #4f5bd5, #feda75); }
  .of-story.of-seen .of-ring { background: var(--of-line); padding: 2px; }
  .of-ring img, .of-ring i { display: block; width: 100%; height: 100%; border-radius: 50%; object-fit: cover;
    border: 3px solid var(--of-bg); background: var(--of-line); }
  .of-story .of-name { max-width: 70px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .of-empty-row { color: var(--of-dim); padding: 6px 0; font-size: 13px; }
  .of-status { color: var(--of-dim); font-size: 13px; text-align: center; padding: 14px 16px; line-height: 1.5; }
  .of-status b { color: var(--of-fg); }
  .of-post { border-bottom: 1px solid var(--of-line); padding-bottom: 6px; }
  .of-head { display: flex; align-items: center; gap: 10px; padding: 10px 12px; }
  .of-head .of-av img, .of-head .of-av i { width: 32px; height: 32px; border-radius: 50%; object-fit: cover; display: block; background: var(--of-line); }
  .of-head .of-who { font-weight: 600; }
  .of-head .of-when { color: var(--of-dim); }
  .of-head .of-open { margin-left: auto; color: var(--of-dim); font-size: 13px; }
  .of-media { position: relative; background: #000; }
  .of-media img, .of-media video { width: 100%; display: block; max-height: 80vh; object-fit: contain; background: #000; }
  .of-track { display: flex; overflow-x: auto; scroll-snap-type: x mandatory; scrollbar-width: none; }
  .of-track::-webkit-scrollbar { display: none; }
  .of-slide { flex: 0 0 100%; scroll-snap-align: center; display: flex; align-items: center; }
  .of-count { position: absolute; top: 10px; right: 12px; background: rgba(0,0,0,.65); color: #fff; font-size: 12px; padding: 3px 9px; border-radius: 12px; }
  .of-dots { position: absolute; bottom: 10px; left: 0; right: 0; display: flex; justify-content: center; gap: 5px; pointer-events: none; }
  .of-dots i { width: 6px; height: 6px; border-radius: 50%; background: rgba(255,255,255,.4); }
  .of-dots i.on { background: #fff; }
  .of-body { padding: 8px 12px 6px; line-height: 1.4; }
  .of-likes { font-weight: 600; margin-bottom: 3px; }
  .of-cap { white-space: pre-line; overflow-wrap: anywhere; }
  .of-cap .of-cap-text { display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; }
  .of-cap.of-open-cap .of-cap-text { display: block; }
  .of-cap .of-more { color: var(--of-dim); }
  .of-comments { color: var(--of-dim); display: block; margin-top: 3px; }
  .of-more-posts { display: block; width: calc(100% - 24px); margin: 14px 12px 24px; padding: 10px; border-radius: 8px;
    background: var(--of-line) !important; font-weight: 600 !important; }
  .of-picker { padding: 6px 16px 18px; border-bottom: 1px solid var(--of-line); }
  /* Room to scroll the last row above Instagram's bottom tab bar on phones. */
  .of-picker:not([hidden]) { padding-bottom: calc(env(safe-area-inset-bottom, 0px) + 96px); }
  .of-picker h2 { font-size: 20px; margin: 8px 0 4px; }
  .of-picker p { color: var(--of-dim); margin: 0 0 12px; line-height: 1.45; }
  .of-picker h3 { font-size: 13px; color: var(--of-dim); font-weight: 600; margin: 16px 0 8px; }
  .of-addform { display: flex; gap: 8px; }
  .of-addform input { flex: 1; min-width: 0; font: inherit; font-size: 16px; color: var(--of-fg); background: var(--of-line);
    border: 0; border-radius: 8px; padding: 10px 12px; outline: none; }
  .of-addform button, .of-done { background: var(--of-blue) !important; color: #fff !important; font-weight: 600 !important;
    border-radius: 8px !important; padding: 10px 14px !important; white-space: nowrap; }
  .of-done { display: block; width: 100%; margin-top: 16px; }
  .of-done:disabled { opacity: .45; cursor: default; }
  .of-msg { min-height: 18px; font-size: 13px; margin-top: 6px; color: var(--of-dim); }
  .of-msg.of-bad { color: #ed4956; }
  .of-chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .of-chip { display: inline-flex; align-items: center; gap: 6px; background: var(--of-line) !important; border-radius: 16px !important;
    padding: 4px 10px 4px 4px !important; font-size: 13px; }
  .of-chip img, .of-chip i { width: 22px; height: 22px; border-radius: 50%; object-fit: cover; background: #555; display: block; }
  .of-chip b { color: var(--of-dim); font-weight: 400; margin-left: 2px; }
  .of-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(78px, 1fr)); gap: 12px 6px; }
  .of-pick { display: flex; flex-direction: column; align-items: center; gap: 5px; font-size: 12px; min-width: 0; position: relative; }
  .of-pick img, .of-pick i { width: 60px; height: 60px; border-radius: 50%; object-fit: cover; display: block; background: var(--of-line);
    border: 3px solid transparent; }
  .of-pick.of-on img, .of-pick.of-on i { border-color: var(--of-blue); }
  .of-pick.of-on::after { content: "✓"; position: absolute; top: 40px; left: calc(50% + 14px); width: 20px; height: 20px;
    border-radius: 50%; background: var(--of-blue); color: #fff; font-size: 12px; line-height: 20px; text-align: center;
    border: 2px solid var(--of-bg); }
  .of-pick span { max-width: 100%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  `;

  function esc(s) {
    return String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  function ago(ms, now) {
    const s = ((now || Date.now()) - ms) / 1000;
    if (s < 60) return "now";
    const m = s / 60; if (m < 60) return Math.floor(m) + "m";
    const h = m / 60; if (h < 24) return Math.floor(h) + "h";
    const d = h / 24; if (d < 7) return Math.floor(d) + "d";
    return Math.floor(d / 7) + "w";
  }

  function avatar(url) {
    return url ? `<img alt="" src="${esc(url)}" referrerpolicy="no-referrer" loading="lazy">` : "<i></i>";
  }

  function mediaHtml(m) {
    return m.kind === "video"
      ? `<video controls playsinline preload="none" src="${esc(m.url)}"${m.poster ? ` poster="${esc(m.poster)}"` : ""}></video>`
      : `<img alt="" src="${esc(m.url)}" referrerpolicy="no-referrer" loading="lazy">`;
  }

  function postHtml(p, now) {
    const media = p.media.length === 1
      ? mediaHtml(p.media[0])
      : `<div class="of-track">${p.media.map((m) => `<div class="of-slide">${mediaHtml(m)}</div>`).join("")}</div>
         <div class="of-count">1/${p.media.length}</div>
         <div class="of-dots">${p.media.map((_, i) => `<i${i ? "" : ' class="on"'}></i>`).join("")}</div>`;
    const link = `/p/${encodeURIComponent(p.code)}/`;
    return `<div class="of-head">
        <button type="button" class="of-av" data-of-only="${esc(p.username)}" aria-label="Only ${esc(p.username)}">${avatar(p.avatar)}</button>
        <div><button type="button" class="of-who" data-of-only="${esc(p.username)}">${esc(p.username)}</button>
          <span class="of-when">· ${ago(p.at, now)}</span></div>
        <a class="of-open" href="${link}">Open</a></div>
      <div class="of-media">${media}</div>
      <div class="of-body">
        ${p.likes ? `<div class="of-likes">${p.likes.toLocaleString("en-US")} likes</div>` : ""}
        ${p.caption ? `<p class="of-cap"><b>${esc(p.username)}</b> <span class="of-cap-text">${esc(p.caption)}</span>
          <button type="button" class="of-more" hidden>more</button></p>` : ""}
        ${p.comments ? `<a class="of-comments" href="${link}">View all ${p.comments.toLocaleString("en-US")} comments</a>` : ""}
      </div>`;
  }

  // Builds the home screen once; update(model) redraws only what changed (posts are keyed, so a
  // playing video or a swiped carousel survives friends loading in).
  function create(doc, handlers) {
    const el = doc.createElement("div");
    el.id = "onlyfriends-home";
    el.innerHTML = `<style>${CSS}</style>
      <div class="of-bar"></div>
      <div class="of-picker" hidden>
        <h2 class="of-ptitle"></h2><p class="of-pintro"></p>
        <form class="of-addform" autocomplete="off">
          <input type="text" name="u" placeholder="Search or add a username" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="done">
          <button type="submit">Add</button></form>
        <div class="of-msg" role="status"></div>
        <div class="of-sugg-wrap"><h3 class="of-sugg-title"></h3><div class="of-grid"></div></div>
        <div class="of-chosen-wrap"><h3 class="of-chosen-title"></h3><div class="of-chips"></div></div>
        <button type="button" class="of-done"></button>
      </div>
      <div id="onlyfriends-stories" aria-label="Friends' stories"></div>
      <div class="of-status" role="status"></div>
      <div class="of-posts"></div>
      <button type="button" class="of-more-posts" hidden>Show more</button>`;
    const $ = (sel) => el.querySelector(sel);
    const keys = {};
    let model = null;
    let shown = PAGE;
    const cards = new Map();

    function redraw(part, key, fn) {
      if (keys[part] === key) return;
      keys[part] = key;
      fn();
    }

    // Lays out one button per item in `box`, reusing the buttons already there (matched by `attr`)
    // and touching a picture only when its address changes. Rebuilding them all reloaded every
    // picture, which flashed the circles black on phones while the picker filled in.
    function syncButtons(box, attr, items, setup) {
      const have = new Map();
      for (const b of Array.from(box.children)) if (b.getAttribute(attr) !== null) have.set(b.getAttribute(attr), b);
      let prev = null;
      for (const it of items) {
        let b = have.get(it.key);
        if (b) have.delete(it.key);
        else {
          b = doc.createElement("button");
          b.type = "button";
          b.setAttribute(attr, it.key);
        }
        setup(b, it);
        const want = prev ? prev.nextSibling : box.firstChild;
        if (want !== b) box.insertBefore(b, want);
        prev = b;
      }
      for (const b of have.values()) b.remove();
    }

    function setAvatar(b, url) {
      const now = b.firstElementChild;
      const cur = now && now.tagName === "IMG" ? now.getAttribute("src") : now && now.tagName === "I" ? "" : null;
      if (cur === (url || "")) return;
      const tmp = doc.createElement("div");
      tmp.innerHTML = avatar(url);
      if (now && (now.tagName === "IMG" || now.tagName === "I")) now.replaceWith(tmp.firstChild);
      else b.insertBefore(tmp.firstChild, b.firstChild);
    }

    function setText(b, cls, text, tag) {
      let s = b.querySelector(`:scope > ${tag}.${cls}`);
      if (!s) { s = doc.createElement(tag); s.className = cls; b.appendChild(s); }
      if (s.textContent !== text) s.textContent = text;
    }

    el.addEventListener("click", (e) => {
      const t = e.target.closest ? e.target : e.target.parentElement;
      const hit = (sel) => t && t.closest(sel);
      let b;
      if ((b = hit("[data-of-story]"))) {
        const names = Array.from(el.querySelectorAll("[data-of-story]"), (x) => x.dataset.ofStory);
        handlers.openStory(b.dataset.ofStory, names.slice(names.indexOf(b.dataset.ofStory) + 1));
      } else if ((b = hit("[data-of-only]"))) {
        e.preventDefault();
        handlers.only(b.dataset.ofOnly);
      } else if ((b = hit("[data-of-toggle]"))) {
        handlers.toggle(b.dataset.ofToggle);
      } else if ((b = hit("[data-of-remove]"))) {
        handlers.remove(b.dataset.ofRemove);
      } else if (hit(".of-clear-only")) {
        handlers.only(null);
      } else if (hit(".of-edit")) {
        handlers.edit(true);
      } else if (hit(".of-done, .of-finish")) {
        handlers.edit(false);
      } else if ((b = hit(".of-more"))) {
        b.closest(".of-cap").classList.add("of-open-cap");
        b.hidden = true;
      } else if (hit(".of-more-posts")) {
        shown += PAGE;
        keys.posts = null;
        update(model);
      }
    });
    el.addEventListener("scroll", (e) => {
      const track = e.target;
      if (!track.classList || !track.classList.contains("of-track")) return;
      const i = Math.round(track.scrollLeft / Math.max(1, track.clientWidth));
      const media = track.parentElement;
      media.querySelectorAll(".of-dots i").forEach((d, k) => d.classList.toggle("on", k === i));
      const count = media.querySelector(".of-count");
      if (count) count.textContent = `${i + 1}/${track.children.length}`;
    }, true);
    const form = $(".of-addform");
    const input = form.querySelector("input");
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (input.value.trim()) handlers.add(input.value.trim());
    });
    input.addEventListener("input", () => {
      // No forced redraw: the grid's key already holds what was typed, and rebuilding 60 avatars
      // on every key made typing lag on phones.
      if (handlers.search) handlers.search(input.value); // redraws once the search state is set
      else if (model) update(model);
    });

    function drawBar(m) {
      const n = m.friends.length;
      const bar = $(".of-bar");
      const key = JSON.stringify([m.picker, m.onlyUser, n, !!n]);
      if (keys.bar === key) return;
      keys.bar = key;
      if (m.picker) {
        bar.innerHTML = `<div class="of-title"><i class="of-dot"></i><span>OnlyFriends</span></div>
          <button type="button" class="of-link of-finish" style="margin-left:auto"${n ? "" : " hidden"}>Done</button>`;
      } else if (m.onlyUser) {
        bar.innerHTML = `<div class="of-title"><i class="of-dot"></i><span>${esc(m.onlyUser)}</span></div>
          <button type="button" class="of-link of-clear-only" style="margin-left:auto">Show all friends</button>`;
      } else {
        bar.innerHTML = `<div class="of-title"><i class="of-dot"></i><span>OnlyFriends</span></div>
          <span class="of-sub">${n} friend${n === 1 ? "" : "s"}</span>
          <button type="button" class="of-link of-edit">Edit</button>`;
      }
    }

    function drawPicker(m) {
      const picker = $(".of-picker");
      picker.hidden = !m.picker;
      if (!m.picker) return;
      const first = m.onboarding; // keep the first-run wording (and layout) until they're done
      $(".of-ptitle").textContent = first ? "Who are your close friends?" : "Your friends";
      $(".of-pintro").textContent = first
        ? "Tap the people you want to see. Instagram here will show only their posts and stories. The list stays on this device."
        : "Tap people to add or remove them. Changes apply right away.";
      const msg = $(".of-msg");
      msg.textContent = (m.message && m.message.text) || "";
      msg.className = "of-msg" + (m.message && m.message.bad ? " of-bad" : "");
      const done = $(".of-done");
      done.textContent = m.friends.length ? `Show my feed (${m.friends.length})` : "Pick at least one friend";
      done.disabled = !m.friends.length;
      redraw("chips", JSON.stringify([m.friends, m.avatars]), () => {
        $(".of-chosen-wrap").hidden = !m.friends.length;
        $(".of-chosen-title").textContent = `Chosen (${m.friends.length})`;
        syncButtons($(".of-chips"), "data-of-remove", m.friends.map((f) => ({ key: f, avatar: m.avatars[f] })), (b, it) => {
          b.className = "of-chip";
          b.setAttribute("aria-label", `Remove ${it.key}`);
          setAvatar(b, it.avatar);
          setText(b, "of-chip-name", it.key, "span");
          if (!b.querySelector(":scope > b")) { const x = doc.createElement("b"); x.textContent = "✕"; b.appendChild(x); }
        });
      });
      const raw = input.value.trim();
      const many = /[\s,;]/.test(raw);
      const q = many ? "" : raw.replace(/^@/, "").toLowerCase();
      const found = q && m.search && m.search.q === q ? m.search.users : [];
      redraw("sugg", JSON.stringify([q, many, m.suggestions, m.friends, found, m.search && m.search.busy]), () => {
        const local = m.suggestions.filter((s) => !q || s.username.includes(q) || (s.name || "").toLowerCase().includes(q));
        const list = local.map((l) => (l.avatar ? l : found.find((f) => f.username === l.username) || l))
          .concat(found.filter((f) => !local.some((l) => l.username === f.username)));
        const busy = q && m.search && m.search.q === q && m.search.busy;
        $(".of-sugg-title").textContent = many ? "Press Add to add everyone in the list" : q
          ? (list.length ? "Matches" : busy ? "Searching people you follow…" : `No one you follow matches. Press Add to look up @${q}`)
          : "People you follow";
        syncButtons($(".of-grid"), "data-of-toggle", list.slice(0, 60).map((s) => Object.assign({ key: s.username }, s)), (b, s) => {
          const on = m.friends.includes(s.username);
          b.className = "of-pick" + (on ? " of-on" : "");
          b.setAttribute("aria-pressed", String(on));
          b.title = s.name || s.username;
          setAvatar(b, s.avatar);
          setText(b, "of-pick-name", s.username, "span");
        });
      });
    }

    function drawStories(m) {
      const row = $("#onlyfriends-stories");
      row.hidden = (m.picker && m.onboarding) || !!m.hideStories;
      redraw("stories", JSON.stringify([m.stories, m.storiesReady]), () => {
        if (!m.stories.length) {
          row.innerHTML = `<div class="of-empty-row">${m.storiesReady ? "No stories from your friends right now" : "Loading stories…"}</div>`;
          return;
        }
        const empty = row.querySelector(".of-empty-row");
        if (empty) empty.remove();
        syncButtons(row, "data-of-story", m.stories.map((s) => Object.assign({ key: s.username }, s)), (b, s) => {
          b.className = "of-story" + (s.unseen ? "" : " of-seen");
          b.setAttribute("aria-label", `Story by ${s.username}`);
          let ring = b.querySelector(":scope > .of-ring");
          if (!ring) { ring = doc.createElement("span"); ring.className = "of-ring"; b.appendChild(ring); }
          setAvatar(ring, s.avatar);
          setText(b, "of-name", s.username, "span");
        });
      });
    }

    function drawPosts(m) {
      const list = $(".of-posts");
      const status = $(".of-status");
      const hide = m.picker && m.onboarding;
      list.hidden = hide;
      let text = "";
      if (!hide) {
        if (m.error) text = m.error;
        else if (m.loading && m.loading.done < m.loading.total) {
          text = `Loading your friends' posts… <b>${m.loading.done}/${m.loading.total}</b>`;
        } else if (!m.posts.length) {
          text = m.onlyUser ? `No posts from <b>${esc(m.onlyUser)}</b> in the last 90 days.` : "No posts from your friends in the last 90 days.";
        }
      }
      status.innerHTML = text;
      status.hidden = !text;
      const visible = hide ? [] : m.posts.slice(0, shown);
      $(".of-more-posts").hidden = hide || m.posts.length <= shown;
      redraw("posts", visible.map((p) => p.code).join(","), () => {
        const keep = new Set(visible.map((p) => p.code));
        for (const [code, card] of cards) if (!keep.has(code)) { card.remove(); cards.delete(code); }
        let prev = null;
        for (const p of visible) {
          let card = cards.get(p.code);
          if (!card) {
            card = doc.createElement("div");
            card.className = "of-post";
            card.dataset.code = p.code;
            card.innerHTML = postHtml(p, m.now);
            cards.set(p.code, card);
          }
          const want = prev ? prev.nextSibling : list.firstChild;
          if (want !== card) list.insertBefore(card, want);
          prev = card;
        }
        // "more" only where the caption is actually cut off.
        (doc.defaultView.requestAnimationFrame || setTimeout)(() => {
          list.querySelectorAll(".of-more[hidden]").forEach((b) => {
            const t = b.parentElement.querySelector(".of-cap-text");
            if (t && t.scrollHeight > t.clientHeight + 4) b.hidden = false;
          });
        });
      });
    }

    function update(m) {
      model = m;
      drawBar(m);
      drawPicker(m);
      drawStories(m);
      drawPosts(m);
    }

    return { el, update, input };
  }

  const api = { create, esc, ago, PAGE };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  root.OnlyFriendsUI = api;
})(typeof globalThis !== "undefined" ? globalThis : this);

// Runs on instagram.com. On the home page it replaces Instagram's ranked feed with your friends'
// own posts and stories (fetched from their profiles with your signed-in session, the way the
// OnlyFriends app does), and onboards you with a friend picker. Elsewhere it keeps the story viewer
// to friends. Nothing leaves the browser: the friend list and the cache live in extension storage.
(function () {
  "use strict";
  const OF = globalThis.OnlyFriends;
  const UI = globalThis.OnlyFriendsUI;
  // The phone script (web/) runs inside another extension, whose own `browser` isn't ours to use.
  const ext = globalThis.__onlyfriendsExt || globalThis.browser || globalThis.chrome;
  const doc = document;
  const MAX_SKIPS = 80; // story viewer: give up skipping after this many non-friends in a row
  const STORIES_TTL = 60 * 1000; // Instagram's story list
  const POSTS_TTL = 15 * 60 * 1000; // each friend's posts
  const GAP_MS = globalThis.__onlyfriendsGapMs || 900; // between profile requests, like a person tapping through profiles
  const BACKOFF_MS = 10 * 60 * 1000; // after Instagram says "slow down"
  const QUEUE_KEY = "onlyfriends-story-queue";
  const IG_APP_ID = "936619743392459"; // the app id Instagram's web client sends with its own API calls

  let state = { enabled: true, friends: [], onlyUser: null };
  let stats = null;
  let scheduled = false;
  let skips = 0;
  let lastSkip = 0;
  let ready = false; // don't touch the page until the friend list has loaded
  let leaving = false;

  // Data from Instagram.
  let tray = null; // everyone with a story (Instagram's story list), null = not loaded
  let trayAt = 0;
  let trayLoading = false;
  let byUser = {}; // friend -> { at, posts, latestReel, seenReel, avatar }
  let refreshing = false;
  let backoffUntil = 0;
  let profilesBroken = false; // the profile query stopped working: fall back to filtering the home feed
  let failures = 0;
  let successes = 0;
  let tokens = null;
  let saveTimer = null;
  let savedSeenKey = "";
  let hiddenTray = null; // Instagram's story row block, when we hid it
  let hiddenFeed = null; // Instagram's feed block, when we hid it

  // The home screen.
  let picker = false; // friend picker open
  let onboarding = false; // first run (no friends yet)
  let message = null;
  let lookingUp = false;
  let following = null; // first page of the accounts you follow (for the picker)
  let followingLoading = false;
  let search = null; // { q, busy, users } — the picker's search over everyone you follow
  let searchTimer = null;
  const searchCache = new Map();
  const home = UI.create(doc, {
    openStory: (name, rest) => openFriendStory(name, rest),
    only: (name) => { setState({ onlyUser: name || null }); scrollHomeIntoView(); },
    toggle: (name) => (state.friends.includes(name) ? removeFriend(name) : addFriend(name, true)),
    remove: (name) => removeFriend(name),
    add: (text) => addTyped(text),
    search: (text) => searchFollowing(text),
    edit: (open) => {
      picker = open;
      if (!open) { onboarding = false; message = null; home.input.value = ""; scrollHomeIntoView(); }
      schedule();
    },
  });

  const style = doc.createElement("style");
  style.textContent = `
    [${OF.HIDE_ATTR}] { display: none !important; }
    #onlyfriends-pill { position: fixed; left: 50%; transform: translateX(-50%); bottom: calc(env(safe-area-inset-bottom, 0px) + 72px);
      z-index: 2147483000; display: flex; align-items: center; gap: 10px; max-width: min(calc(100vw - 24px), 440px);
      background: #1a1a1a; color: #f5f5f5; border: 1px solid #2c2c2c; border-radius: 999px; padding: 8px 14px;
      font: 600 13px -apple-system, BlinkMacSystemFont, "SF Pro Text", sans-serif; box-shadow: 0 8px 28px rgba(0,0,0,.55); }
    #onlyfriends-pill[hidden] { display: none; }
    #onlyfriends-pill .of-dot { width: 10px; height: 10px; border-radius: 50%; flex: 0 0 auto;
      background: conic-gradient(from 180deg, #feda75, #fa7e1e, #d62976, #962fbf, #4f5bd5, #feda75); }
    #onlyfriends-pill .of-text { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; font-weight: 400; }
    #onlyfriends-pill .of-text b { font-weight: 600; }
    #onlyfriends-pill button { background: none; border: none; color: #0095f6; font: inherit; cursor: pointer; padding: 0; }
    #onlyfriends-skip { position: fixed; inset: 0; z-index: 2147483001; background: #000; color: #8e8e8e; display: flex;
      align-items: center; justify-content: center; font: 14px -apple-system, BlinkMacSystemFont, sans-serif; }
    #onlyfriends-skip[hidden] { display: none; }`;

  const pill = doc.createElement("div");
  pill.id = "onlyfriends-pill";
  pill.hidden = true;
  pill.setAttribute("role", "status");
  pill.innerHTML = '<span class="of-dot"></span><span class="of-text"></span><button type="button" hidden></button>';
  pill.querySelector("button").addEventListener("click", () => setState({ onlyUser: null }));

  const skipCover = doc.createElement("div");
  skipCover.id = "onlyfriends-skip";
  skipCover.hidden = true;
  skipCover.textContent = "Skipping stories from people who aren't your friends…";

  // ---- helpers ------------------------------------------------------------------------------------

  // Page navigation (a full load, so Instagram opens the story viewer fresh). Tests swap it out.
  function go(url) {
    leaving = true; // the page is about to be replaced; don't act on it again
    if (typeof globalThis.__onlyfriendsGo === "function") globalThis.__onlyfriendsGo(url);
    else location.assign(url);
  }

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const canFetch = () => typeof globalThis.fetch === "function";

  function readQueue() {
    try { return JSON.parse(sessionStorage.getItem(QUEUE_KEY) || "[]"); } catch (_) { return []; }
  }
  function clearQueue() {
    try { sessionStorage.removeItem(QUEUE_KEY); } catch (_) { /* private mode */ }
  }
  function writeQueue(q) {
    try { sessionStorage.setItem(QUEUE_KEY, JSON.stringify(q)); } catch (_) { /* private mode */ }
  }

  // Open one friend's stories; the friends after it play next (non-friends in between are skipped).
  function openFriendStory(name, rest) {
    writeQueue(rest || []);
    go("/stories/" + encodeURIComponent(name) + "/");
  }

  function setState(patch) {
    state = Object.assign({}, state, patch);
    ext.storage.local.set(patch);
    schedule();
  }

  function isFeedPage() {
    return location.pathname === "/" || location.pathname === "";
  }

  // Signed in and the home feed is up (the logged-out page is also "/", and on phones it wraps its
  // "Log in" screen in an <article>, so posts alone don't prove it's the feed).
  function feedReady() {
    return !!doc.querySelector("article, [aria-label^='Story by' i]") && !loggedOutPage();
  }

  // No signed-in cookie, and the page offers to log in (a link on desktop; on phones a plain
  // "Log in" button, with the menu pointing at /u/... placeholders).
  function loggedOutPage() {
    if (cookie("ds_user_id")) return false;
    if (doc.querySelector("a[href*='/accounts/login'], a[href^='/u/'], input[name='username'], #loginForm")) return true;
    return Array.from(doc.querySelectorAll("button, [role='button']"))
      .some((b) => !home.el.contains(b) && /^log ?in$/i.test((b.textContent || "").trim()));
  }

  function visibleName(name) {
    return state.onlyUser ? name === state.onlyUser : (state.friends || []).includes(name);
  }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  }

  function scrollHomeIntoView() {
    if (home.el.isConnected && home.el.getBoundingClientRect().top < 0 && home.el.scrollIntoView) home.el.scrollIntoView();
  }

  // ---- Instagram requests (same site, the user's own session) ------------------------------------

  function cookie(name) {
    const m = new RegExp("(?:^|; )" + name + "=([^;]*)").exec(doc.cookie || "");
    return m ? decodeURIComponent(m[1]) : "";
  }

  async function getTokens(force) {
    if (tokens && !force) return tokens;
    const text = Array.from(doc.querySelectorAll("script:not([src])"), (s) => s.textContent).join("\n");
    tokens = OF.pageTokens(text);
    if (!tokens || force) {
      const r = await fetch("/", { credentials: "include" });
      tokens = OF.pageTokens(await r.text()) || tokens;
    }
    return tokens;
  }

  // One friend's latest posts and story time, as their profile shows them.
  async function fetchProfile(name, retried) {
    const t = await getTokens(false);
    if (!t) return { ok: false, error: "no page tokens" };
    const body = new URLSearchParams({
      fb_dtsg: t.dtsg, lsd: t.lsd, doc_id: OF.TIMELINE_DOC_ID, fb_api_req_friendly_name: OF.TIMELINE_QUERY,
      server_timestamps: "true", variables: JSON.stringify(OF.timelineVariables(name)),
    });
    const r = await fetch("/api/graphql", {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/x-www-form-urlencoded", "X-CSRFToken": cookie("csrftoken"),
        "X-IG-App-ID": IG_APP_ID, "X-FB-LSD": t.lsd, "X-FB-Friendly-Name": OF.TIMELINE_QUERY },
      body: body.toString(),
    });
    if (r.status === 429) return { ok: false, rateLimited: true };
    let json = null;
    try { json = await r.json(); } catch (_) { /* HTML: session or token problem */ }
    const res = OF.parseTimeline(json, name);
    if (!res.ok && !retried) {
      await getTokens(true); // tokens rotate; try once more with fresh ones
      return fetchProfile(name, true);
    }
    return res;
  }

  function loadTray() {
    if (trayLoading || !canFetch() || Date.now() - trayAt < STORIES_TTL) return;
    trayLoading = true;
    trayAt = Date.now();
    Promise.resolve()
      .then(() => fetch("/api/v1/feed/reels_tray/", { credentials: "include", headers: { "X-IG-App-ID": IG_APP_ID } }))
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status))))
      .then((json) => { tray = OF.storiesFromTray(json); })
      .catch(() => { tray = tray || null; })
      .then(() => { trayLoading = false; schedule(); });
  }

  function fresh(name) {
    const e = byUser[name];
    return e && Date.now() - e.at < POSTS_TTL;
  }

  // Fetch friends whose posts are stale, one at a time (the friend in "only" view first).
  async function refreshProfiles() {
    if (refreshing || profilesBroken || !canFetch() || Date.now() < backoffUntil) return;
    const order = state.onlyUser ? [state.onlyUser] : (state.friends || []).slice();
    const todo = order.filter((n) => !fresh(n));
    if (!todo.length) return;
    refreshing = true;
    try {
      for (const name of todo) {
        if (leaving || !isFeedPage() || state.enabled === false) break;
        if (!visibleName(name) || fresh(name)) continue;
        let res;
        try { res = await fetchProfile(name); } catch (e) { res = { ok: false, error: String(e) }; }
        if (res.rateLimited) { backoffUntil = Date.now() + BACKOFF_MS; break; }
        if (res.ok) {
          successes += 1;
          byUser[name] = { at: Date.now(), posts: res.posts, latestReel: res.latestReel, seenReel: res.seenReel, avatar: res.avatar };
        } else {
          failures += 1;
          // Never worked at all: Instagram changed the query. Show the home feed, filtered, instead.
          if (!successes && failures >= 2) { profilesBroken = true; break; }
          byUser[name] = Object.assign({}, byUser[name] || { posts: [] }, { at: Date.now() - POSTS_TTL + 60000 });
        }
        saveCache();
        schedule();
        await sleep(GAP_MS);
      }
    } finally {
      refreshing = false;
      schedule();
    }
  }

  function saveCache() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const since = Date.now() - OF.FEED_DAYS * 24 * 3600 * 1000;
      const keep = {};
      for (const name of state.friends || []) {
        const e = byUser[name];
        if (e) keep[name] = Object.assign({}, e, { posts: (e.posts || []).filter((p) => p.at >= since) });
      }
      ext.storage.local.set({ cache: keep }).catch(() => {});
    }, 500);
  }

  // ---- friend list -------------------------------------------------------------------------------

  function addFriend(name, fromList) {
    if (state.friends.includes(name)) return;
    setState({ friends: state.friends.concat(name) });
    message = { text: `Added ${name}` };
    if (!fromList) home.input.value = "";
    refreshProfiles();
  }

  function removeFriend(name) {
    const patch = { friends: state.friends.filter((f) => f !== name) };
    if (state.onlyUser === name) patch.onlyUser = null;
    setState(patch);
    message = { text: `Removed ${name}` };
  }

  // Typed in the picker: a username, @name or profile link. Checked against Instagram first.
  async function addTyped(text) {
    if (lookingUp) return;
    const parsed = OF.parseUsernames(text);
    if (!parsed.valid.length) {
      message = { text: `"${text}" isn't a valid Instagram username`, bad: true };
      return schedule();
    }
    for (const name of parsed.valid) {
      if (state.friends.includes(name)) { message = { text: `${name} is already a friend` }; continue; }
      if (!canFetch() || profilesBroken) { addFriend(name); continue; }
      lookingUp = true;
      message = { text: `Looking up ${name}…` };
      schedule();
      let res;
      try { res = await fetchProfile(name); } catch (e) { res = { ok: false }; }
      lookingUp = false;
      if (res.ok && (res.posts.length || res.avatar || res.latestReel)) {
        byUser[name] = { at: Date.now(), posts: res.posts, latestReel: res.latestReel, seenReel: res.seenReel, avatar: res.avatar };
        addFriend(name);
        saveCache();
      } else if (res.rateLimited) {
        message = { text: "Instagram asked to slow down. Try again in a few minutes.", bad: true };
      } else {
        message = { text: `Couldn't find ${name} on Instagram`, bad: true };
      }
    }
    schedule();
  }

  function followingUrl(extra) {
    const me = cookie("ds_user_id");
    return me ? `/api/v1/friendships/${encodeURIComponent(me)}/following/?count=50${extra || ""}` : null;
  }

  const known = new Map(); // username -> { name, avatar } from any list Instagram gave us

  function toPeople(json) {
    const people = ((json && json.users) || []).map((u) => ({
      username: OF.normalizeUsername(u.username), name: u.full_name || "", avatar: u.profile_pic_url || null,
    })).filter((u) => u.username);
    for (const p of people) known.set(p.username, p);
    return people;
  }

  // The picker's first screen: people you follow (Instagram's own following list, first page).
  function loadFollowing() {
    if (following || followingLoading || !canFetch() || !picker) return;
    const url = followingUrl("");
    if (!url) return;
    followingLoading = true;
    fetch(url, { credentials: "include", headers: { "X-IG-App-ID": IG_APP_ID } })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status))))
      .then((json) => { following = toPeople(json); })
      .catch(() => { following = []; })
      .then(() => { followingLoading = false; schedule(); });
  }

  // Search everyone you follow by username or name (what Instagram's own "Following" search does).
  function searchFollowing(text) {
    clearTimeout(searchTimer);
    const q = String(text || "").trim().replace(/^@/, "").toLowerCase();
    if (!q || /[\s,;]/.test(q) || !canFetch()) { search = null; return schedule(); }
    if (searchCache.has(q)) { search = { q, busy: false, users: searchCache.get(q) }; return schedule(); }
    search = { q, busy: true, users: [] };
    schedule();
    searchTimer = setTimeout(() => {
      const url = followingUrl("&query=" + encodeURIComponent(q));
      if (!url) return;
      fetch(url, { credentials: "include", headers: { "X-IG-App-ID": IG_APP_ID } })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status))))
        .then((json) => toPeople(json))
        .catch(() => [])
        .then((users) => {
          searchCache.set(q, users);
          if (search && search.q === q) search = { q, busy: false, users };
          schedule();
        });
    }, 350);
  }

  // People to pick from: everyone you follow who has a story, the accounts you follow, and accounts
  // in your home feed.
  // The list only ever grows, and a person keeps the first picture we found, so the grid doesn't
  // reshuffle (and swallow taps) while Instagram loads and unloads posts in the hidden feed.
  const picks = new Map();
  function suggestions() {
    const offer = (p) => {
      if (!p || !p.username) return;
      const had = picks.get(p.username);
      if (!had) picks.set(p.username, { username: p.username, name: p.name || "", avatar: p.avatar || null });
      else if (!had.avatar && p.avatar) had.avatar = p.avatar;
    };
    for (const s of tray || []) offer(s);
    for (const s of following || []) offer(s);
    for (const a of doc.querySelectorAll("article")) {
      if (a.closest("#onlyfriends-home")) continue;
      const name = OF.postAuthors(a)[0];
      const img = a.querySelector("img[alt$='profile picture']");
      offer({ username: name, avatar: img ? img.getAttribute("src") : null });
    }
    for (const f of state.friends) {
      const k = known.get(f);
      offer({ username: f, name: k && k.name, avatar: (byUser[f] && byUser[f].avatar) || (k && k.avatar) });
    }
    return Array.from(picks.values(), (p) => ({ ...p }));
  }

  // ---- the home screen ---------------------------------------------------------------------------

  function mountHome(ownRow) {
    const nativeTray = OF.nativeStoryTray(doc);
    const feed = OF.nativeFeed(doc);
    const anchor = nativeTray || feed;
    if (!anchor || !anchor.parentElement) return false;
    if (home.el.nextElementSibling !== anchor) anchor.parentElement.insertBefore(home.el, anchor);
    const keep = new Set();
    if (nativeTray && ownRow) { setHidden(nativeTray, true); keep.add(nativeTray); }
    if (hiddenTray && !keep.has(hiddenTray)) setHidden(hiddenTray, false); // Instagram redrew: the old block isn't the row any more
    hiddenTray = keep.size ? nativeTray : null;
    return true;
  }

  // Never leave our screen inside something we hid (Instagram can move its blocks around under us).
  function unhideAroundHome() {
    for (let p = home.el.parentElement; p; p = p.parentElement) setHidden(p, false);
  }

  // Our own story row needs Instagram's story list or friends' profiles; with neither, Instagram's
  // row stays, filtered to friends.
  function ownStoryRow() {
    return tray !== null || (canFetch() && !profilesBroken);
  }

  function setHidden(el, hidden) {
    if (!el) return;
    if (hidden && !el.hasAttribute(OF.HIDE_ATTR)) el.setAttribute(OF.HIDE_ATTR, "");
    if (!hidden && el.hasAttribute(OF.HIDE_ATTR)) el.removeAttribute(OF.HIDE_ATTR);
  }

  function renderHome() {
    const now = Date.now();
    const friends = state.friends || [];
    const posts = profilesBroken ? [] : OF.friendsFeed(byUser, state, now);
    const stories = OF.friendsStories(profilesBroken ? {} : byUser, tray, state, now);
    const avatars = {};
    for (const s of suggestions()) avatars[s.username] = s.avatar;
    const loaded = (state.onlyUser ? [state.onlyUser] : friends).filter((n) => byUser[n]).length;
    const total = state.onlyUser ? 1 : friends.length;
    let error = null;
    if (profilesBroken) {
      error = "Couldn't load your friends' profiles from Instagram right now, so this shows friends' posts from your home feed below.";
    } else if (!canFetch()) {
      error = "Showing friends' posts from your home feed below.";
    } else if (Date.now() < backoffUntil && loaded < total) {
      error = "Instagram asked to slow down. More of your friends' posts will load in a few minutes.";
    }
    home.update({
      now, friends, onlyUser: state.onlyUser, picker, onboarding, message, avatars, hideStories: !ownStoryRow(),
      suggestions: suggestions(), search, stories, storiesReady: tray !== null || loaded >= total,
      posts, loading: { done: loaded, total }, error,
    });
    stats = {
      posts: posts.length, hiddenPosts: 0, stories: stories.length, hiddenStories: 0,
      seen: Object.fromEntries(friends.filter((f) => byUser[f]).map((f) => [f, byUser[f]])),
    };
  }

  // Remember friends' avatars, last post and live story for the popup's Friends list.
  function saveSeen() {
    const out = {};
    for (const [name, e] of Object.entries((stats && stats.seen) || {})) {
      const last = (e.posts || []).reduce((m, p) => Math.max(m, p.at), 0);
      out[name] = {
        avatar: e.avatar || null,
        postAt: last ? new Date(last).toISOString() : null,
        storyAt: e.latestReel && Date.now() - e.latestReel < 24 * 3600e3 ? new Date(e.latestReel).toISOString() : null,
      };
    }
    const key = JSON.stringify(out);
    if (key === savedSeenKey || !Object.keys(out).length) return;
    savedSeenKey = key;
    ext.storage.local.get({ seen: {} }).then(({ seen }) => ext.storage.local.set({ seen: Object.assign(seen, out) })).catch(() => {});
  }

  // Home feed with our own screen on top: Instagram's ranked feed is hidden (which also stops it
  // loading more), unless the profiles can't be loaded, then it's shown filtered to friends.
  function runHome() {
    if (!state.friends.length && !picker) { picker = true; onboarding = true; }
    loadTray();
    loadFollowing();
    refreshProfiles();
    const ownRow = ownStoryRow();
    if (!mountHome(ownRow)) return false;
    const feed = OF.nativeFeed(doc);
    const useNative = profilesBroken || !canFetch();
    if (hiddenFeed && hiddenFeed !== feed) setHidden(hiddenFeed, false);
    setHidden(feed, !useNative || (picker && onboarding));
    hiddenFeed = feed;
    if (useNative) {
      const s = OF.applyFilter(doc, Object.assign({}, state, { storyRow: ownRow }));
      renderHome();
      stats.posts = s.posts;
      stats.hiddenPosts = s.hiddenPosts;
    } else {
      renderHome();
    }
    unhideAroundHome();
    saveSeen();
    return true;
  }

  function renderPill(homeShown) {
    const text = pill.querySelector(".of-text");
    const clear = pill.querySelector("button");
    const feedLoaded = stats && stats.posts + stats.hiddenPosts + stats.stories + stats.hiddenStories > 0;
    if (homeShown || state.enabled === false || !isFeedPage() || !feedLoaded) { pill.hidden = true; return; }
    const n = (state.friends || []).length;
    clear.hidden = !state.onlyUser;
    clear.textContent = "Show all friends";
    if (!n) {
      text.innerHTML = "<b>OnlyFriends</b> · add friends from the toolbar button to see their posts";
    } else if (stats.posts === 0) {
      text.innerHTML = state.onlyUser
        ? `<b>Only ${esc(state.onlyUser)}</b> · nothing from them loaded yet. Keep scrolling.`
        : "<b>OnlyFriends</b> · nothing from your friends loaded yet. Keep scrolling.";
    } else {
      const who = state.onlyUser ? `Only ${esc(state.onlyUser)}` : `${n} friend${n === 1 ? "" : "s"}`;
      text.innerHTML = `<b>${who}</b> · ${stats.hiddenPosts + stats.hiddenStories} hidden`;
    }
    pill.hidden = false;
  }

  // ---- story viewer ------------------------------------------------------------------------------

  // The story viewer plays every account in tray order; step past the ones that aren't friends.
  function handleStoryViewer() {
    if (!OF.shouldSkipStory(location.pathname, state)) {
      const current = OF.storyViewerUser(location.pathname);
      if (current) {
        const q = readQueue();
        if (q.includes(current)) writeQueue(q.filter((n) => n !== current));
      }
      skips = 0;
      skipCover.hidden = true;
      return;
    }
    skipCover.hidden = false;
    // Opened from the friends row: jump straight to the next friend instead of stepping through
    // everyone else's stories.
    let fromRow = false;
    try { fromRow = sessionStorage.getItem(QUEUE_KEY) !== null; } catch (_) { /* private mode */ }
    if (fromRow) {
      const queue = readQueue().filter(visibleName);
      if (queue.length) {
        writeQueue(queue.slice(1));
        go("/stories/" + encodeURIComponent(queue[0]) + "/");
      } else {
        clearQueue(); // that was the last friend with a story: back to the feed
        go("/");
      }
      return;
    }
    const now = Date.now();
    if (now - lastSkip < 350) { schedule(400); return; }
    lastSkip = now;
    const next = OF.storyNextButton(doc);
    if (next && skips < MAX_SKIPS) {
      skips += 1;
      next.click();
      schedule(400);
    } else {
      // No friend left to show: close the viewer, back to the feed.
      skips = 0;
      skipCover.hidden = true;
      const close = OF.storyCloseButton(doc);
      if (close) close.click(); else go("/");
    }
  }

  // ---- main loop ---------------------------------------------------------------------------------

  function run() {
    scheduled = false;
    if (!ready || leaving || !doc.defaultView) return; // not loaded yet, or the page is going away
    let homeShown = false;
    if (state.enabled === false) {
      OF.clearFilter(doc);
      if (home.el.isConnected) home.el.remove();
      stats = { posts: 0, hiddenPosts: 0, stories: 0, hiddenStories: 0, seen: {} };
    } else if (isFeedPage() && feedReady()) {
      homeShown = runHome();
    } else if (!isFeedPage()) {
      if (home.el.isConnected) home.el.remove();
      stats = { posts: 0, hiddenPosts: 0, stories: 0, hiddenStories: 0, seen: {} };
    }
    if (isFeedPage()) clearQueue();
    handleStoryViewer();
    renderPill(homeShown);
  }

  function schedule(delay) {
    if (scheduled && !delay) return;
    scheduled = true;
    if (delay) setTimeout(run, delay);
    else (globalThis.requestAnimationFrame || ((f) => setTimeout(f, 16)))(run);
  }

  ext.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg && msg.type === "onlyfriends:status" && ready) {
      run();
      const s = stats || { posts: 0, hiddenPosts: 0, stories: 0, hiddenStories: 0 };
      sendResponse({
        stats: { posts: s.posts, hiddenPosts: s.hiddenPosts, stories: s.stories, hiddenStories: s.hiddenStories },
        profileUser: OF.profilePageUser(location.pathname),
        onFeed: isFeedPage(),
      });
    }
    return false;
  });

  ext.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    for (const key of ["enabled", "friends", "onlyUser"]) {
      if (changes[key]) state[key] = changes[key].newValue;
    }
    if (changes.friends) refreshProfiles();
    schedule();
  });

  // Our own changes inside the home screen don't need a re-run.
  const observer = new MutationObserver((records) => {
    if (records.every((r) => home.el.contains(r.target))) return;
    schedule();
  });
  observer.observe(doc.documentElement, { childList: true, subtree: true });
  globalThis.addEventListener("pagehide", (e) => {
    if (e.persisted) return; // kept in the back/forward cache; resumes as is
    leaving = true;
    observer.disconnect();
  });
  (doc.head || doc.documentElement).appendChild(style);
  doc.documentElement.appendChild(pill);
  doc.documentElement.appendChild(skipCover);
  ext.storage.local.get({ enabled: true, friends: [], onlyUser: null, cache: {}, seen: {}, owner: null, accounts: {} }).then(async (saved) => {
    // Each Instagram account has its own friends: swap lists if someone else is signed in now.
    const swap = OF.switchAccount(saved, cookie("ds_user_id"));
    if (swap) {
      await ext.storage.local.set(swap).catch(() => {});
      Object.assign(saved, swap);
    }
    byUser = saved.cache || {};
    state = { enabled: saved.enabled, friends: saved.friends || [], onlyUser: saved.onlyUser || null };
    ready = true;
    run();
  }).catch((e) => console.error("OnlyFriends couldn't start:", e)); // leaves Instagram, and the saved list, alone
})();

})();
