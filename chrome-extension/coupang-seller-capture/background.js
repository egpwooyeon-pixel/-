importScripts("shared.js");

const MAX_PRODUCTS_PER_BATCH = 30;
const MAX_KEYWORDS_PER_BATCH = 50;
const TAB_LOAD_TIMEOUT_MS = 15000;
const DELAY_AFTER_LOAD_MS = 900;
const DELAY_AFTER_TAB_CLICK_MS = 1200;
// Base pacing delays between requests. These get random jitter added
// (see delayWithJitter) so the request cadence doesn't look like a
// perfectly uniform bot interval, and they're intentionally
// conservative — the goal is to look like unhurried manual browsing,
// not to squeeze out maximum throughput.
const DELAY_BETWEEN_PRODUCTS_MS = 4000;
const DELAY_BETWEEN_KEYWORDS_MS = 8000;

// In-memory flags for the running batch. Checked directly (no storage
// round-trip) so "중지" takes effect within one checkpoint instead of
// waiting on an async read. These only live as long as this service
// worker instance does; see the startup reconciliation block at the
// bottom for what happens if Chrome terminates the worker mid-batch.
let isRunning = false;
let cancelRequested = false;
let stopReason = ""; // "cancelled" | "blocked" | ""

// Mirrors repeatCycleState.running (chrome.storage) in memory so the
// other "already_running" guards below can check it synchronously,
// without an extra storage round-trip on every button click. Reset to
// false on service-worker startup and reconstructed from storage if a
// cycle was actually still running — see the startup reconciliation
// block at the bottom.
let repeatCycleRunning = false;

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function delayWithJitter(baseMs, jitterRatio = 0.35) {
  const jitter = Math.floor(baseMs * jitterRatio * Math.random());
  return delay(baseMs + jitter);
}

function formatDateTime(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

function buildCoupangSearchUrl(keyword) {
  return `https://www.coupang.com/np/search?component=&q=${encodeURIComponent(keyword)}&channel=user`;
}

const SELLER_DEALS_URL = "https://www.coupang.com/np/omp";

async function getBatchStatus() {
  const { batchStatus } = await chrome.storage.local.get("batchStatus");
  return (
    batchStatus || {
      running: false,
      mode: "",
      total: 0,
      done: 0,
      failed: 0,
      duplicates: 0,
      currentTitle: "",
      keywordTotal: 0,
      keywordDone: 0,
      currentKeyword: "",
    }
  );
}

async function setBatchStatus(patch) {
  const current = await getBatchStatus();
  await chrome.storage.local.set({ batchStatus: { ...current, ...patch } });
}

// Skips adding a record if the same seller offer (see
// extractCapturedItemKey in shared.js) is already stored, so
// re-capturing a tab/product that was already saved — pressing the
// shortcut twice, running "열려있는 탭 모두 캡처" again, the same
// product surfacing under two different keywords — doesn't pile up
// duplicate rows in the CSV. Returns whether it actually added a row.
//
// Also best-effort pushes the new record straight to the configured
// Google Sheet (see postRecordsToSheet in shared.js). If that isn't
// configured or the request fails, the record just stays
// sheetSynced: false — the "지금 동기화" button in the popup catches
// up anything still unsynced, so a flaky network never loses data.
async function appendRecord(record) {
  const { records } = await chrome.storage.local.get("records");
  const list = Array.isArray(records) ? records : [];
  const key = extractCapturedItemKey(record.pageUrl);
  const alreadyCaptured = list.some((r) => extractCapturedItemKey(r.pageUrl) === key);
  if (alreadyCaptured) return { added: false };

  const newRecord = { ...record, itemKey: key, sheetSynced: false };
  list.push(newRecord);
  await chrome.storage.local.set({ records: list });

  const syncResult = await postRecordsToSheet([newRecord]).catch(() => ({ ok: false }));
  if (syncResult && syncResult.ok) {
    const { records: latest } = await chrome.storage.local.get("records");
    const latestList = Array.isArray(latest) ? latest : [];
    const idx = latestList.findIndex((r) => extractCapturedItemKey(r.pageUrl) === key);
    if (idx !== -1) latestList[idx].sheetSynced = true;
    await chrome.storage.local.set({ records: latestList });
  }

  return { added: true };
}

function markBlocked() {
  cancelRequested = true;
  stopReason = "blocked";
}

function waitForTabComplete(tabId, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      if (settled) return;
      settled = true;
      chrome.tabs.onUpdated.removeListener(listener);
      clearTimeout(timer);
    };
    const listener = (updatedTabId, info) => {
      if (updatedTabId === tabId && info.status === "complete") {
        cleanup();
        resolve(true);
      }
    };
    const timer = setTimeout(() => {
      cleanup();
      resolve(false);
    }, timeoutMs);
    chrome.tabs.onUpdated.addListener(listener);
  });
}

async function closeTabSafely(tabId) {
  try {
    await chrome.tabs.remove(tabId);
  } catch (e) {
    // tab may already be closed
  }
}

async function checkBlockedOnTab(tabId) {
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      func: isCoupangBlockedPage,
    });
    return !!(results && results[0] && results[0].result);
  } catch (err) {
    return false;
  }
}

// Opens a Coupang search results page for `keyword`, harvests the
// product links on it, and closes the tab. Returns { links, blocked }
// — a bad/empty keyword just yields links: [], but a detected block
// page sets blocked: true so the caller stops the whole run instead
// of continuing to hammer a page that's actively refusing access.
async function fetchKeywordProductLinks(keyword, rocketOnly) {
  let tab;
  try {
    tab = await chrome.tabs.create({ url: buildCoupangSearchUrl(keyword), active: false });
  } catch (err) {
    return { links: [], blocked: false };
  }
  try {
    await waitForTabComplete(tab.id, TAB_LOAD_TIMEOUT_MS);
    if (cancelRequested) return { links: [], blocked: false };
    await delayWithJitter(DELAY_AFTER_LOAD_MS);
    if (cancelRequested) return { links: [], blocked: false };

    if (await checkBlockedOnTab(tab.id)) {
      markBlocked();
      return { links: [], blocked: true };
    }

    if (rocketOnly) {
      const clicked = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: clickRocketFilterIfPresent,
      });
      if (clicked && clicked[0] && clicked[0].result) {
        await delayWithJitter(1000);
        if (cancelRequested) return { links: [], blocked: false };
      }
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: findProductLinksOnListingPage,
      args: [!!rocketOnly],
    });
    const links = (results && results[0] && results[0].result) || [];
    return { links, blocked: false };
  } catch (err) {
    return { links: [], blocked: false };
  } finally {
    await closeTabSafely(tab.id);
  }
}

// Same idea as fetchKeywordProductLinks, but for the "판매자특가" hub
// page (coupang.com/np/omp) — that page has one fixed URL and filters
// in place via its own in-page search box instead of a ?q= URL, so this
// opens the fixed URL once and drives that search box via
// searchSellerDealsPage() (see shared.js) rather than building a
// per-keyword URL. searchFailed: true means the search box itself
// couldn't be found/used (Coupang changed the page's markup) — distinct
// from an empty result, so the caller can tell "no matches" apart from
// "couldn't even search".
async function fetchSellerDealsProductLinks(keyword, rocketOnly) {
  let tab;
  try {
    tab = await chrome.tabs.create({ url: SELLER_DEALS_URL, active: false });
  } catch (err) {
    return { links: [], blocked: false };
  }
  try {
    await waitForTabComplete(tab.id, TAB_LOAD_TIMEOUT_MS);
    if (cancelRequested) return { links: [], blocked: false };
    await delayWithJitter(DELAY_AFTER_LOAD_MS);
    if (cancelRequested) return { links: [], blocked: false };

    if (await checkBlockedOnTab(tab.id)) {
      markBlocked();
      return { links: [], blocked: true };
    }

    const searchResults = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: searchSellerDealsPage,
      args: [keyword],
    });
    const searchOk = !!(searchResults && searchResults[0] && searchResults[0].result && searchResults[0].result.ok);
    if (!searchOk) {
      return { links: [], blocked: false, searchFailed: true };
    }
    if (cancelRequested) return { links: [], blocked: false };

    if (rocketOnly) {
      const clicked = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: clickRocketFilterIfPresent,
      });
      if (clicked && clicked[0] && clicked[0].result) {
        await delayWithJitter(1000);
        if (cancelRequested) return { links: [], blocked: false };
      }
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: findProductLinksOnListingPage,
      args: [!!rocketOnly],
    });
    const links = (results && results[0] && results[0].result) || [];
    return { links, blocked: false };
  } catch (err) {
    return { links: [], blocked: false };
  } finally {
    await closeTabSafely(tab.id);
  }
}

// Processes one product tab, bailing out early at each checkpoint if
// the user has requested a stop, so cancellation doesn't have to wait
// for the slowest step (tab load) to finish. `keyword` is recorded
// alongside the seller info when this product came from a keyword
// search, so the CSV can be grouped by keyword; it's "" for captures
// triggered from a listing page or a single product page.
async function processOneProduct(url, keyword) {
  const tab = await chrome.tabs.create({ url, active: false });
  try {
    await waitForTabComplete(tab.id, TAB_LOAD_TIMEOUT_MS);
    if (cancelRequested) return { ok: false, cancelled: true };
    await delayWithJitter(DELAY_AFTER_LOAD_MS);
    if (cancelRequested) return { ok: false, cancelled: true };

    if (await checkBlockedOnTab(tab.id)) {
      markBlocked();
      return { ok: false, blocked: true };
    }

    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: clickShippingTabIfPresent,
    });
    if (cancelRequested) return { ok: false, cancelled: true };
    await delayWithJitter(DELAY_AFTER_TAB_CLICK_MS);
    if (cancelRequested) return { ok: false, cancelled: true };

    const injectionResults = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractCoupangSellerInfo,
    });
    const result = injectionResults && injectionResults[0] && injectionResults[0].result;

    if (result && result.success) {
      const { added } = await appendRecord({
        ...result.data,
        keyword: keyword || "",
        capturedAt: formatDateTime(new Date()),
      });
      return { ok: true, title: result.data.productTitle, duplicate: !added };
    }
    return { ok: false, title: "", reason: result ? result.reason : "no_result" };
  } catch (err) {
    return { ok: false, title: "", reason: "exception" };
  } finally {
    await closeTabSafely(tab.id);
  }
}

// Extracts seller info from a tab that's already loaded — no
// navigation, no new request beyond the in-page "배송/교환/반품
// 안내" click if the info isn't showing yet. Used by both the
// keyboard-shortcut single capture and the "capture all open tabs"
// feature below.
async function extractFromTab(tabId) {
  const tryOnce = async () => {
    const r = await chrome.scripting.executeScript({ target: { tabId }, func: extractCoupangSellerInfo });
    return r && r[0] && r[0].result;
  };
  let result = await tryOnce();
  if (result && !result.success && result.reason === "not_found") {
    await chrome.scripting.executeScript({ target: { tabId }, func: clickShippingTabIfPresent });
    await delay(600);
    result = await tryOnce();
  }
  return result;
}

const PRODUCT_URL_PATTERN = /\/vp\/products\/\d+/;

async function findOpenProductTabs() {
  const tabs = await chrome.tabs.query({ url: "*://www.coupang.com/*" });
  return tabs.filter((t) => t.url && PRODUCT_URL_PATTERN.test(t.url));
}

// Reads seller info out of tabs the user already has open (opened by
// their own clicks, not created by this extension) instead of
// creating any new navigation. No new HTTP requests originate from
// this extension here, so it carries essentially none of the
// request-pattern risk the auto-navigating batch modes do.
async function captureOpenTabs(closeAfterCapture) {
  isRunning = true;
  cancelRequested = false;
  stopReason = "";

  const tabs = await findOpenProductTabs();

  await setBatchStatus({
    running: true,
    mode: "open-tabs",
    total: tabs.length,
    done: 0,
    failed: 0,
    duplicates: 0,
    currentTitle: "",
    error: "",
    startedAt: Date.now(),
  });

  if (tabs.length === 0) {
    isRunning = false;
    await setBatchStatus({ running: false, error: "no_open_tabs" });
    return;
  }

  for (let i = 0; i < tabs.length; i++) {
    if (cancelRequested) break;
    const tab = tabs[i];

    if (await checkBlockedOnTab(tab.id)) {
      markBlocked();
      break;
    }

    const result = await extractFromTab(tab.id);
    const status = await getBatchStatus();
    if (result && result.success) {
      const { added } = await appendRecord({ ...result.data, keyword: "", capturedAt: formatDateTime(new Date()) });
      await setBatchStatus({
        done: status.done + 1,
        duplicates: status.duplicates + (added ? 0 : 1),
        currentTitle: result.data.productTitle,
      });
      if (closeAfterCapture) {
        try {
          await chrome.tabs.remove(tab.id);
        } catch (err) {
          // tab may already be closed; nothing to do
        }
      }
    } else {
      // Deliberately left open even when closeAfterCapture is on — a
      // failed tab is exactly the one the user needs to go look at.
      await setBatchStatus({ done: status.done + 1, failed: status.failed + 1 });
    }

    if (cancelRequested) break;
    if (i < tabs.length - 1) await delayWithJitter(1200, 0.5);
  }

  isRunning = false;
  await setBatchStatus({ running: false, error: stopReason });
}

// productDelaySeconds (from the popup's "상품 사이 대기시간" field)
// overrides the default DELAY_BETWEEN_PRODUCTS_MS pacing when given —
// lets the user slow things down further if they're seeing blocks even
// at the default pace, without needing a code change each time.
function resolveProductDelayMs(productDelaySeconds) {
  const seconds = Number(productDelaySeconds);
  if (!Number.isFinite(seconds) || seconds < 3) return DELAY_BETWEEN_PRODUCTS_MS;
  return Math.min(seconds, 120) * 1000;
}

async function startBatch(sourceTabId, rocketOnly, productDelaySeconds) {
  isRunning = true;
  cancelRequested = false;
  stopReason = "";
  const productDelayMs = resolveProductDelayMs(productDelaySeconds);

  let links = [];
  try {
    if (rocketOnly) {
      const clicked = await chrome.scripting.executeScript({
        target: { tabId: sourceTabId },
        func: clickRocketFilterIfPresent,
      });
      if (clicked && clicked[0] && clicked[0].result) {
        await delayWithJitter(1000);
      }
    }

    const linkResults = await chrome.scripting.executeScript({
      target: { tabId: sourceTabId },
      func: findProductLinksOnListingPage,
      args: [!!rocketOnly],
    });
    links = (linkResults && linkResults[0] && linkResults[0].result) || [];
  } catch (err) {
    isRunning = false;
    await setBatchStatus({ running: false, mode: "listing", error: "listing_read_failed" });
    return;
  }

  const capped = links.slice(0, MAX_PRODUCTS_PER_BATCH);

  await setBatchStatus({
    running: true,
    mode: "listing",
    total: capped.length,
    done: 0,
    failed: 0,
    duplicates: 0,
    currentTitle: "",
    error: "",
    startedAt: Date.now(),
  });

  if (capped.length === 0) {
    isRunning = false;
    await setBatchStatus({ running: false, error: "no_links_found" });
    return;
  }

  for (let i = 0; i < capped.length; i++) {
    if (cancelRequested) break;

    const res = await processOneProduct(capped[i], "");
    const status = await getBatchStatus();
    await setBatchStatus({
      done: status.done + 1,
      failed: status.failed + (res.ok ? 0 : 1),
      duplicates: status.duplicates + (res.duplicate ? 1 : 0),
      currentTitle: res.title || status.currentTitle,
    });

    if (res.cancelled || res.blocked || cancelRequested) break;
    if (i < capped.length - 1) await delayWithJitter(productDelayMs);
  }

  isRunning = false;
  await setBatchStatus({ running: false, error: stopReason });
}

async function startKeywordBatch(rawKeywords, perKeywordCount, rocketOnly, source, productDelaySeconds) {
  isRunning = true;
  cancelRequested = false;
  stopReason = "";
  const useSellerDeals = source === "sellerDeals";
  const productDelayMs = resolveProductDelayMs(productDelaySeconds);

  const keywords = rawKeywords
    .map((k) => (k || "").trim())
    .filter((k) => k.length > 0)
    .slice(0, MAX_KEYWORDS_PER_BATCH);
  const perKeyword = Math.min(Math.max(1, perKeywordCount || MAX_PRODUCTS_PER_BATCH), MAX_PRODUCTS_PER_BATCH);

  if (keywords.length === 0) {
    isRunning = false;
    await setBatchStatus({ running: false, mode: "keywords", error: "no_keywords" });
    return;
  }

  await setBatchStatus({
    running: true,
    mode: "keywords",
    keywordTotal: keywords.length,
    keywordDone: 0,
    currentKeyword: "",
    total: 0,
    done: 0,
    failed: 0,
    duplicates: 0,
    currentTitle: "",
    error: "",
    startedAt: Date.now(),
  });

  for (let k = 0; k < keywords.length; k++) {
    if (cancelRequested) break;
    const keyword = keywords[k];
    await setBatchStatus({ currentKeyword: keyword, total: 0, done: 0, currentTitle: "" });

    const { links, blocked, searchFailed } = useSellerDeals
      ? await fetchSellerDealsProductLinks(keyword, rocketOnly)
      : await fetchKeywordProductLinks(keyword, rocketOnly);
    if (blocked || cancelRequested) break;
    if (searchFailed) {
      // Couldn't even use the page's search box this time — skip this
      // keyword rather than silently scraping whatever unfiltered/wrong
      // set happened to be on screen, and keep going with the rest.
      const status = await getBatchStatus();
      await setBatchStatus({ keywordDone: status.keywordDone + 1 });
      if (k < keywords.length - 1) await delayWithJitter(DELAY_BETWEEN_KEYWORDS_MS);
      continue;
    }

    const capped = links.slice(0, perKeyword);
    await setBatchStatus({ total: capped.length });

    let keywordStoppedEarly = false;
    for (let i = 0; i < capped.length; i++) {
      if (cancelRequested) {
        keywordStoppedEarly = true;
        break;
      }
      const res = await processOneProduct(capped[i], keyword);
      const status = await getBatchStatus();
      await setBatchStatus({
        done: status.done + 1,
        failed: status.failed + (res.ok ? 0 : 1),
        duplicates: status.duplicates + (res.duplicate ? 1 : 0),
        currentTitle: res.title || status.currentTitle,
      });
      if (res.cancelled || res.blocked || cancelRequested) {
        keywordStoppedEarly = true;
        break;
      }
      if (i < capped.length - 1) await delayWithJitter(productDelayMs);
    }

    if (keywordStoppedEarly) break;

    const status = await getBatchStatus();
    await setBatchStatus({ keywordDone: status.keywordDone + 1 });

    if (k < keywords.length - 1) await delayWithJitter(DELAY_BETWEEN_KEYWORDS_MS);
  }

  isRunning = false;
  await setBatchStatus({ running: false, error: stopReason });
}

// Same keyword → link-gathering as startKeywordBatch, but instead of
// opening each product tab, extracting, and closing it, this just opens
// the tab and leaves it there — no click-through, no data extraction, no
// closing. The idea (per user request): the automated part that risks
// looking bot-like is opening pages quickly, so keep just that part,
// pace it slowly, and let the user run the existing (safest) "열려있는
// 쿠팡 상품 탭 모두 캡처" afterward — that one only reads tabs already
// open, no new requests at all.
async function startOpenProductTabs(rawKeywords, perKeywordCount, rocketOnly, source, productDelaySeconds) {
  isRunning = true;
  cancelRequested = false;
  stopReason = "";
  const useSellerDeals = source === "sellerDeals";
  const productDelayMs = resolveProductDelayMs(productDelaySeconds);

  const keywords = rawKeywords
    .map((k) => (k || "").trim())
    .filter((k) => k.length > 0)
    .slice(0, MAX_KEYWORDS_PER_BATCH);
  const perKeyword = Math.min(Math.max(1, perKeywordCount || MAX_PRODUCTS_PER_BATCH), MAX_PRODUCTS_PER_BATCH);

  if (keywords.length === 0) {
    isRunning = false;
    await setBatchStatus({ running: false, mode: "open-tabs-keywords", error: "no_keywords" });
    return;
  }

  await setBatchStatus({
    running: true,
    mode: "open-tabs-keywords",
    keywordTotal: keywords.length,
    keywordDone: 0,
    currentKeyword: "",
    total: 0,
    done: 0,
    failed: 0,
    duplicates: 0,
    currentTitle: "",
    error: "",
    startedAt: Date.now(),
  });

  for (let k = 0; k < keywords.length; k++) {
    if (cancelRequested) break;
    const keyword = keywords[k];
    await setBatchStatus({ currentKeyword: keyword, total: 0, done: 0, currentTitle: "" });

    let blocked = false;
    let searchFailed = false;
    let keywordStoppedEarly = false;

    if (useSellerDeals) {
      // These cards have no href to harvest up front (see
      // clickSellerDealsProductCard in shared.js) — total is an upper
      // bound (perKeyword) rather than a known count, since we only
      // find out how many cards actually exist as we click through them.
      await setBatchStatus({ total: perKeyword });
      const result = await openSellerDealsProductTabsForKeyword(keyword, rocketOnly, perKeyword, productDelayMs);
      blocked = result.blocked;
      searchFailed = result.searchFailed;
      if (cancelRequested) keywordStoppedEarly = true;
    } else {
      const { links, blocked: linksBlocked } = await fetchKeywordProductLinks(keyword, rocketOnly);
      blocked = linksBlocked;
      if (!blocked && !cancelRequested) {
        const capped = links.slice(0, perKeyword);
        await setBatchStatus({ total: capped.length });
        for (let i = 0; i < capped.length; i++) {
          if (cancelRequested) {
            keywordStoppedEarly = true;
            break;
          }
          try {
            await chrome.tabs.create({ url: capped[i], active: false });
          } catch (err) {
            // couldn't open this one; still count it and move on
          }
          const status = await getBatchStatus();
          await setBatchStatus({ done: status.done + 1 });
          if (cancelRequested) {
            keywordStoppedEarly = true;
            break;
          }
          if (i < capped.length - 1) await delayWithJitter(productDelayMs);
        }
      }
    }

    if (blocked || cancelRequested) break;
    if (searchFailed) {
      const status = await getBatchStatus();
      await setBatchStatus({ keywordDone: status.keywordDone + 1 });
      if (k < keywords.length - 1) await delayWithJitter(DELAY_BETWEEN_KEYWORDS_MS);
      continue;
    }
    if (keywordStoppedEarly) break;

    const status = await getBatchStatus();
    await setBatchStatus({ keywordDone: status.keywordDone + 1 });

    if (k < keywords.length - 1) await delayWithJitter(DELAY_BETWEEN_KEYWORDS_MS);
  }

  isRunning = false;
  await setBatchStatus({ running: false, error: stopReason });
}

// Seller-deals equivalent of fetchKeywordProductLinks + the tabs.create
// loop above, but click-driven: these cards have no href (see
// clickSellerDealsProductCard in shared.js) — a real hand-click was
// confirmed (by the user, live) to open the product in a brand-new tab
// — so instead of harvesting URLs up front, this opens the search-
// results tab once, searches it, then clicks through its cards one at a
// time, pacing between clicks the same way every other "one page at a
// time" flow here does. Keeps the search tab open until every click is
// done (unlike fetchSellerDealsProductLinks, which closes it right
// after harvesting), then closes just that one tab.
async function openSellerDealsProductTabsForKeyword(keyword, rocketOnly, perKeyword, productDelayMs) {
  let tab;
  try {
    tab = await chrome.tabs.create({ url: SELLER_DEALS_URL, active: false });
  } catch (err) {
    return { opened: 0, blocked: false };
  }
  try {
    await waitForTabComplete(tab.id, TAB_LOAD_TIMEOUT_MS);
    if (cancelRequested) return { opened: 0, blocked: false };
    await delayWithJitter(DELAY_AFTER_LOAD_MS);
    if (cancelRequested) return { opened: 0, blocked: false };

    if (await checkBlockedOnTab(tab.id)) {
      markBlocked();
      return { opened: 0, blocked: true };
    }

    const searchResults = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: searchSellerDealsPage,
      args: [keyword],
    });
    const searchOk = !!(searchResults && searchResults[0] && searchResults[0].result && searchResults[0].result.ok);
    if (!searchOk) return { opened: 0, blocked: false, searchFailed: true };
    if (cancelRequested) return { opened: 0, blocked: false };

    if (rocketOnly) {
      const clicked = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: clickRocketFilterIfPresent,
      });
      if (clicked && clicked[0] && clicked[0].result) {
        await delayWithJitter(1000);
        if (cancelRequested) return { opened: 0, blocked: false };
      }
    }

    let opened = 0;
    for (let i = 0; i < perKeyword; i++) {
      if (cancelRequested) break;
      let clickResult;
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: clickSellerDealsProductCard,
          args: [i],
        });
        clickResult = results && results[0] && results[0].result;
      } catch (err) {
        break;
      }
      if (!clickResult || !clickResult.ok) break; // ran out of cards on this page

      opened++;
      const status = await getBatchStatus();
      await setBatchStatus({ done: status.done + 1 });
      if (cancelRequested) break;
      if (i < perKeyword - 1) await delayWithJitter(productDelayMs);
    }

    return { opened };
  } catch (err) {
    return { opened: 0, blocked: false };
  } finally {
    await closeTabSafely(tab.id);
  }
}

// --- 네이버 스토어 리뷰 수집 -----------------------------------------
// Reuses the same isRunning/cancelRequested flags as the Coupang batch
// flows above (only one automated run at a time, and "중지" works the
// same way), and the same pacing philosophy (one scroll-load at a time,
// with a jittered delay between them) rather than hammering the
// (infinite-scroll) review list quickly. clickNaverSortOption,
// loadMoreNaverReviews and extractVisibleNaverReviews (all in
// shared.js) were built and confirmed against real page markup the
// user provided — see the README for what's still unverified.

const NAVER_REVIEW_PAGE_DELAY_MS = 3000;
const NAVER_REVIEW_TARGET_PER_SORT = 500;
// With the photo filter on, the whole point is gathering photos for the
// blog/Threads tools, so there's no reason to spend half the run on
// "평점 낮은순" (low-rating-first) — those are mostly complaint text
// with few/no photos and aren't usable for promotional content anyway.
// Skip that pass and put its whole budget into the one sort mode that
// actually yields usable photo reviews (최신순).
const NAVER_REVIEW_TARGET_PER_SORT_PHOTO_ONLY = 1000;
const NAVER_SORT_MODES = [
  { label: "최신순", matches: ["최신순"] },
  { label: "평점 낮은순", matches: ["평점낮은순", "평점 낮은순"] },
];
const NAVER_SORT_MODES_PHOTO_ONLY = [{ label: "최신순", matches: ["최신순"] }];

async function getNaverReviewStatus() {
  const { naverReviewStatus } = await chrome.storage.local.get("naverReviewStatus");
  return (
    naverReviewStatus || {
      running: false,
      phase: "",
      collected: 0,
      target: NAVER_REVIEW_TARGET_PER_SORT,
      total: 0,
      error: "",
    }
  );
}

async function setNaverReviewStatus(patch) {
  const current = await getNaverReviewStatus();
  await chrome.storage.local.set({ naverReviewStatus: { ...current, ...patch } });
}

// Each review's `data-shp-contents-id` (confirmed via live DevTools
// inspection) is a real, stable numeric review id — use it directly
// when present. Falls back to reviewer id + date + a body snippet for
// any Naver template that doesn't expose that id.
function naverReviewDedupeKey(review) {
  if (review.reviewId) return "id:" + review.reviewId;
  return [review.reviewerId, review.date, (review.body || "").slice(0, 40)].join("|");
}

async function appendNaverReviews(newReviews) {
  const { naverReviews } = await chrome.storage.local.get("naverReviews");
  const list = Array.isArray(naverReviews) ? naverReviews : [];
  const seen = new Set(list.map(naverReviewDedupeKey));
  let added = 0;
  newReviews.forEach((r) => {
    const key = naverReviewDedupeKey(r);
    if (seen.has(key)) return;
    seen.add(key);
    list.push(r);
    added++;
  });
  await chrome.storage.local.set({ naverReviews: list });
  return added;
}

// clickNaverSortOption's first call may only open a dropdown menu
// ("opened_menu") instead of actually selecting the option, when the
// wanted label isn't directly visible yet — retrying a couple more
// times after a short wait covers that case (the option should be
// directly clickable once the menu is open).
async function setNaverSortWithRetry(tabId, matches) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let result;
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: clickNaverSortOption,
        args: [matches],
      });
      result = results && results[0] && results[0].result;
    } catch (err) {
      return false;
    }
    if (result && result.ok) return true;
    if (!result || result.reason !== "opened_menu") return false;
    await delay(800);
  }
  return false;
}

// Same retry shape as setNaverSortWithRetry above, for the "포토/동영상"
// filter — clickNaverPhotoVideoFilter (shared.js) opens a panel on its
// first call (returning reason:"opened_menu") rather than applying the
// filter directly, so this needs the same "try, wait, try again" loop.
async function setNaverPhotoVideoFilterWithRetry(tabId) {
  for (let attempt = 0; attempt < 3; attempt++) {
    let result;
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId },
        func: clickNaverPhotoVideoFilter,
      });
      result = results && results[0] && results[0].result;
    } catch (err) {
      return false;
    }
    if (result && result.ok) return true;
    if (!result || result.reason !== "opened_menu") return false;
    await delay(800);
  }
  return false;
}

// Collects up to NAVER_REVIEW_TARGET_PER_SORT reviews for each sort
// mode in NAVER_SORT_MODES, on the given tab (must already be a Naver
// product page with its review section visible/open). Clears any
// previously collected reviews at the start of each run — this is
// "give me a fresh 최신순 500 + 평점낮은순 500", not an accumulating log.
async function startNaverReviewCollection(tabId, photoOnly) {
  isRunning = true;
  cancelRequested = false;
  stopReason = "";

  await chrome.storage.local.set({ naverReviews: [] });
  await setNaverReviewStatus({
    running: true,
    phase: "",
    collected: 0,
    total: 0,
    target: NAVER_REVIEW_TARGET_PER_SORT,
    error: "",
    startedAt: Date.now(),
  });

  let pageUrl = "";
  try {
    const tab = await chrome.tabs.get(tabId);
    pageUrl = tab.url || "";
  } catch (err) {
    // ignore; pageUrl stays blank
  }

  // Applied once, before any sort mode — the "포토/동영상" type filter
  // and the 정렬(sort) control are independent axes in this UI, so
  // switching sort afterward doesn't need the type filter re-applied.
  // Best-effort: if the filter control can't be found, collection
  // still proceeds (unfiltered) rather than aborting outright — same
  // "skip and continue" philosophy as a missing sort button below.
  if (photoOnly) {
    await setNaverReviewStatus({ phase: "포토/동영상 필터 적용 중" });
    const filterOk = await setNaverPhotoVideoFilterWithRetry(tabId);
    if (!filterOk) {
      await setNaverReviewStatus({ error: '"포토/동영상" 필터 버튼을 찾지 못해 전체 리뷰로 진행합니다' });
    } else {
      await delayWithJitter(1200);
    }
  }

  const sortModes = photoOnly ? NAVER_SORT_MODES_PHOTO_ONLY : NAVER_SORT_MODES;
  const targetPerSort = photoOnly ? NAVER_REVIEW_TARGET_PER_SORT_PHOTO_ONLY : NAVER_REVIEW_TARGET_PER_SORT;

  for (const sortMode of sortModes) {
    if (cancelRequested) break;
    await setNaverReviewStatus({ phase: sortMode.label, collected: 0 });

    const sortOk = await setNaverSortWithRetry(tabId, sortMode.matches);
    if (!sortOk) {
      await setNaverReviewStatus({ error: `"${sortMode.label}" 정렬 버튼을 찾지 못해 건너뜀` });
      continue;
    }
    await delayWithJitter(1500);
    if (cancelRequested) break;

    let collectedForSort = 0;
    let pageCount = 0;
    const MAX_PAGES = 120; // safety cap in case pagination never signals "no more"

    while (collectedForSort < targetPerSort && pageCount < MAX_PAGES && !cancelRequested) {
      let pageReviews = [];
      try {
        const results = await chrome.scripting.executeScript({
          target: { tabId },
          func: extractVisibleNaverReviews,
        });
        pageReviews = (results && results[0] && results[0].result) || [];
      } catch (err) {
        break;
      }

      // Blog/Threads promo content shouldn't be built from 1~2-star
      // complaints — when collecting specifically for that (photoOnly),
      // drop low-rating reviews here rather than just skipping the
      // "평점낮은순" sort pass, since a low-rated review can still show
      // up while sorted by 최신순.
      const usable = photoOnly ? pageReviews.filter((r) => !r.rating || Number(r.rating) >= 3) : pageReviews;

      const tagged = usable.map((r) => ({
        ...r,
        sortLabel: sortMode.label,
        pageUrl,
        capturedAt: formatDateTime(new Date()),
      }));
      const added = await appendNaverReviews(tagged);
      collectedForSort += added;

      const status = await getNaverReviewStatus();
      await setNaverReviewStatus({ collected: collectedForSort, total: status.total + added });

      if (collectedForSort >= targetPerSort || cancelRequested) break;

      // loadMoreNaverReviews already spends up to ~40s internally
      // retrying before it reports no growth, but a real person
      // scrolling never actually "gives up" after one stall — they
      // just keep scrolling. A single ok:false here used to end the
      // whole sort pass immediately, which turned out to be the real
      // reason collection plateaued at a few dozen reviews on a page
      // with thousands available even though the user confirmed manual
      // scrolling kept loading more: one transient stall (a slow
      // batch, a render hiccup) was being read as "list exhausted".
      // Require several CONSECUTIVE failures — each with its own full
      // internal retry budget — before concluding the list is actually
      // done.
      let hasNext = false;
      let consecutiveNoGrowth = 0;
      const MAX_CONSECUTIVE_NO_GROWTH = 5;
      while (!hasNext && consecutiveNoGrowth < MAX_CONSECUTIVE_NO_GROWTH && !cancelRequested) {
        try {
          const nextResults = await chrome.scripting.executeScript({
            target: { tabId },
            func: loadMoreNaverReviews,
          });
          hasNext = !!(nextResults && nextResults[0] && nextResults[0].result && nextResults[0].result.ok);
        } catch (err) {
          hasNext = false;
        }
        if (hasNext) break;
        consecutiveNoGrowth++;
        if (consecutiveNoGrowth < MAX_CONSECUTIVE_NO_GROWTH) {
          await setNaverReviewStatus({
            phase: `${sortMode.label} (더 불러오는 중 — 재시도 ${consecutiveNoGrowth}/${MAX_CONSECUTIVE_NO_GROWTH - 1})`,
          });
          await delayWithJitter(4000);
        }
      }
      await setNaverReviewStatus({ phase: sortMode.label });
      if (!hasNext) break;

      pageCount++;
      await delayWithJitter(NAVER_REVIEW_PAGE_DELAY_MS);
    }
  }

  isRunning = false;
  await setNaverReviewStatus({ running: false, error: cancelRequested ? "cancelled" : "" });
}

// --- 네이버 플레이스(지도) 영수증리뷰 수집 ------------------------
// extractVisiblePlaceReviews and loadMorePlaceReviews (shared.js) were
// built and confirmed against real markup the user pasted — a review
// card's outerHTML, and (confirmed on two different place pages) the
// list's own "펼쳐서 더보기" button, which loadMorePlaceReviews clicks
// rather than relying on scroll (scroll alone was confirmed NOT to
// auto-load more). No sort control is touched here (unlike the Smart
// Store collector above) — this just collects whatever's currently
// sorted/visible, since the place panel's own "추천순/최신순" sort
// buttons haven't been inspected yet. Runs with `allFrames: true`
// because it isn't confirmed whether the review panel on a
// map.naver.com place page is same-frame or an embedded
// pcmap.place.naver.com iframe — each frame is tried and empty results
// from the wrong one are harmless.
const PLACE_REVIEW_TARGET = 150;

async function getPlaceReviewStatus() {
  const { placeReviewStatus } = await chrome.storage.local.get("placeReviewStatus");
  return (
    placeReviewStatus || {
      running: false,
      phase: "",
      collected: 0,
      target: PLACE_REVIEW_TARGET,
      error: "",
    }
  );
}

async function setPlaceReviewStatus(patch) {
  const current = await getPlaceReviewStatus();
  await chrome.storage.local.set({ placeReviewStatus: { ...current, ...patch } });
}

// No stable per-review id is exposed in the markup seen so far, so
// this falls back to the same kind of composite key the Smart Store
// collector uses when it lacks one: reviewer + date + a body snippet.
function placeReviewDedupeKey(review) {
  return [review.userId, review.date, (review.body || "").slice(0, 40)].join("|");
}

async function appendPlaceReviews(newReviews) {
  const { placeReviews } = await chrome.storage.local.get("placeReviews");
  const list = Array.isArray(placeReviews) ? placeReviews : [];
  const seen = new Set(list.map(placeReviewDedupeKey));
  let added = 0;
  newReviews.forEach((r) => {
    const key = placeReviewDedupeKey(r);
    if (seen.has(key)) return;
    seen.add(key);
    list.push(r);
    added++;
  });
  await chrome.storage.local.set({ placeReviews: list });
  return added;
}

// Loads all the way first (clicking "더보기" repeatedly), then does
// ONE reveal-everything scroll sweep, then ONE extraction pass over
// the whole list — rather than the earlier design, which re-extracted
// all currently-rendered cards after every single "더보기" click. That
// repeated-extraction design silently lost photos: a card extracted
// early (before its lazyload-wrapper had rendered any `<img>`) got
// permanently locked in with empty photoUrls by appendPlaceReviews's
// dedupe-skip, even though a later pass — after more scrolling had
// happened — would have read the real photos out of the same card.
// Confirmed live: 150 reviews collected that way came back with only
// 3 reviews' worth of photos. Extracting once, after revealAllPlaceCards
// has had a chance to trigger every card's lazyload, avoids that
// entirely.
async function startPlaceReviewCollection(tabId) {
  isRunning = true;
  cancelRequested = false;
  stopReason = "";

  await chrome.storage.local.set({ placeReviews: [] });
  await setPlaceReviewStatus({
    running: true,
    phase: "리뷰 목록 불러오는 중",
    collected: 0,
    target: PLACE_REVIEW_TARGET,
    error: "",
    startedAt: Date.now(),
  });

  let pageUrl = "";
  try {
    const tab = await chrome.tabs.get(tabId);
    pageUrl = tab.url || "";
  } catch (err) {
    // ignore; pageUrl stays blank
  }

  let cardCount = 0;
  let round = 0;
  const MAX_ROUNDS = 40;

  while (cardCount < PLACE_REVIEW_TARGET && round < MAX_ROUNDS && !cancelRequested) {
    let hasNext = false;
    try {
      const nextResults = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: loadMorePlaceReviews,
      });
      // allFrames:true runs this in every frame on the page, including
      // ones with nothing to do with reviews (ad/map-tile iframes) —
      // those always come back {ok:false, before:0, after:0}. Picking
      // just the first truthy result (an earlier version of this did)
      // can grab one of those instead of the frame that actually has
      // the review list, making a perfectly normal page look like "no
      // reviews found". Aggregate across all frames instead: hasNext
      // is true if ANY frame succeeded, and cardCount takes the
      // largest `after` seen (the real review frame's), not whichever
      // frame happened to run first.
      const frameResults = (nextResults || []).map((r) => r && r.result).filter(Boolean);
      hasNext = frameResults.some((r) => r.ok);
      const maxAfter = frameResults.reduce((max, r) => (typeof r.after === "number" ? Math.max(max, r.after) : max), 0);
      cardCount = Math.max(cardCount, maxAfter);
    } catch (err) {
      hasNext = false;
    }

    if (round === 0 && cardCount === 0 && !hasNext) {
      await setPlaceReviewStatus({
        running: false,
        error: "리뷰를 찾지 못했습니다 — 플레이스 리뷰 탭이 화면에 보이는 상태인지 확인하거나, 리뷰 카드 outerHTML을 다시 보내주세요.",
      });
      isRunning = false;
      return;
    }

    await setPlaceReviewStatus({ phase: `리뷰 목록 불러오는 중 (${cardCount}건)` });

    if (!hasNext || cardCount >= PLACE_REVIEW_TARGET || cancelRequested) break;

    round++;
    await delayWithJitter(2500);
  }

  if (cancelRequested) {
    isRunning = false;
    await setPlaceReviewStatus({ running: false, error: "cancelled" });
    return;
  }

  await setPlaceReviewStatus({ phase: `사진 불러오는 중 (${cardCount}건, 시간이 좀 걸릴 수 있습니다)` });
  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: revealAllPlaceCards,
    });
  } catch (err) {
    // Best-effort — extraction still proceeds even if this fails, just
    // with whatever photos happened to already be rendered.
  }

  await setPlaceReviewStatus({ phase: "리뷰 추출 중" });
  let pageReviews = [];
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: extractVisiblePlaceReviews,
    });
    pageReviews = (results || []).flatMap((r) => (r && r.result) || []);
  } catch (err) {
    isRunning = false;
    await setPlaceReviewStatus({
      running: false,
      error: "리뷰 추출 중 오류: " + ((err && err.message) || "알 수 없는 오류"),
    });
    return;
  }

  const tagged = pageReviews.map((r) => ({ ...r, pageUrl, capturedAt: formatDateTime(new Date()) }));
  const added = await appendPlaceReviews(tagged);

  isRunning = false;
  await setPlaceReviewStatus({ running: false, collected: added, phase: `${added}건 수집됨` });
}

// --- 네이버 플레이스 리뷰 사진 다운로드 ---------------------------
// This has to run here, not in popup.js: a popup's own script is torn
// down the instant the popup loses focus (clicking elsewhere, the OS
// download notification stealing focus, etc.), so a sequential loop
// over dozens of photos living only in the popup stopped dead after
// whatever download was in flight — confirmed live ("사진이 한장만
// 다운로드됨"). Every other multi-step job in this extension already
// runs here for the same reason; this brings photo downloads in line
// with that instead of being the one exception.
let placePhotoDownloadRunning = false;

async function getPlacePhotoDownloadStatus() {
  const { placePhotoDownloadStatus } = await chrome.storage.local.get("placePhotoDownloadStatus");
  return placePhotoDownloadStatus || { running: false, total: 0, done: 0, failed: 0, error: "" };
}

async function setPlacePhotoDownloadStatus(patch) {
  const current = await getPlacePhotoDownloadStatus();
  await chrome.storage.local.set({ placePhotoDownloadStatus: { ...current, ...patch } });
}

function sanitizeForFilename(s) {
  return (s || "").replace(/[\\/:*?"<>|]/g, "_").trim();
}

// ---------- 사이트 이미지 모음 다운로드 ----------
// popup.js 가 활성 탭에서 미리 찾아 보여준 카테고리(메뉴) 링크 중 고른 것만 넘겨주면,
// 그 탭 안에서(=같은 출처라 CORS 제약 없이) 각 카테고리 페이지를 fetch 해 <img> 주소를 모으고,
// 실제 다운로드는 chrome.downloads 로 "사이트이미지/<사이트명>/<카테고리명>/..." 에 받는다.
// 리뷰 사진 다운로드(startPlacePhotoDownload)와 같은 구조 — 팝업을 닫아도 계속 진행된다.
let imageCollectRunning = false;
const IMAGE_COLLECT_MAX_CATEGORIES = 40;
const IMAGE_COLLECT_MAX_PER_CATEGORY = 300;
const IMAGE_EXT_RE = /\.(jpg|jpeg|png|webp|gif|svg)(?:[?&]|$)/i;

async function getImageCollectStatus() {
  const { imageCollectStatus } = await chrome.storage.local.get("imageCollectStatus");
  return (
    imageCollectStatus || { running: false, catTotal: 0, catDone: 0, done: 0, failed: 0, currentCategory: "", error: "" }
  );
}

async function setImageCollectStatus(patch) {
  const current = await getImageCollectStatus();
  await chrome.storage.local.set({ imageCollectStatus: { ...current, ...patch } });
}

async function collectImageUrlsFromPage(tabId, pageUrl) {
  try {
    const injected = await chrome.scripting.executeScript({
      target: { tabId },
      func: (url) => {
        return fetch(url)
          .then((r) => (r.ok ? r.text() : ""))
          .then((html) => {
            if (!html) return [];
            const doc = new DOMParser().parseFromString(html, "text/html");
            const urls = [...doc.querySelectorAll("img[src], img[data-src]")]
              .map((img) => img.getAttribute("src") || img.getAttribute("data-src"))
              .filter(Boolean)
              .map((src) => {
                try {
                  return new URL(src, url).href;
                } catch (_) {
                  return null;
                }
              })
              .filter(Boolean);
            return [...new Set(urls)];
          })
          .catch(() => []);
      },
      args: [pageUrl],
    });
    const result = injected && injected[0] && injected[0].result;
    return Array.isArray(result) ? result : [];
  } catch (err) {
    return [];
  }
}

async function startImageCollect(tabId, siteLabel, categories) {
  if (imageCollectRunning) return { ok: false, reason: "already_running" };
  const cats = (Array.isArray(categories) ? categories : []).slice(0, IMAGE_COLLECT_MAX_CATEGORIES);
  if (cats.length === 0) return { ok: false, reason: "no_categories" };

  imageCollectRunning = true;
  await setImageCollectStatus({
    running: true,
    catTotal: cats.length,
    catDone: 0,
    done: 0,
    failed: 0,
    currentCategory: "",
    error: "",
  });

  const siteFolder = sanitizeForFilename(siteLabel) || "사이트";
  const seenImages = new Set();
  let done = 0;
  let failed = 0;
  let catDone = 0;

  for (const cat of cats) {
    await setImageCollectStatus({ currentCategory: cat.label });
    const imageUrls = await collectImageUrlsFromPage(tabId, cat.url);
    const catFolder = sanitizeForFilename(cat.label) || `카테고리${catDone + 1}`;

    let idx = 0;
    for (const url of imageUrls.slice(0, IMAGE_COLLECT_MAX_PER_CATEGORY)) {
      if (seenImages.has(url)) continue; // 여러 카테고리에 같이 나오는 공통 이미지(로고 등) 중복 방지
      seenImages.add(url);
      idx++;
      const extMatch = url.match(IMAGE_EXT_RE);
      const ext = extMatch ? extMatch[1].toLowerCase() : "jpg";
      const filename = `사이트이미지/${siteFolder}/${catFolder}/${catFolder}_${String(idx).padStart(3, "0")}.${ext}`;

      try {
        await chrome.downloads.download({ url, filename, saveAs: false });
      } catch (err) {
        failed++;
      }
      done++;
      await setImageCollectStatus({ done, failed });
      await new Promise((resolve) => setTimeout(resolve, 150));
    }

    catDone++;
    await setImageCollectStatus({ catDone });
  }

  imageCollectRunning = false;
  await setImageCollectStatus({ running: false, done, failed, currentCategory: "" });
  return { ok: true };
}

// ---------- 모든카테고리 전체캡처 (사이트 전체 화면 캡처) ----------
// "카테고리 찾기"로 찾은 목록 중 고른 카테고리(홈 포함)를 순서대로 방문해, 보이는 부분만이 아니라
// 페이지 전체 길이를 캡처한다. chrome.tabs.captureVisibleTab 은 보이는 영역만 찍히므로,
// 크롬 개발자도구 프로토콜(CDP, chrome.debugger)의 Page.captureScreenshot(captureBeyondViewport)
// 을 대신 쓴다 — 캡처하는 동안 "확장프로그램이 디버깅 중" 알림 막대가 잠깐 뜨는 건 정상이다.
// 사용자 탭은 건드리지 않고, 이 작업 전용 백그라운드 탭을 하나 열어 순서대로 이동하며 쓰고 끝나면 닫는다.
let siteCaptureRunning = false;
const SITE_CAPTURE_MAX_CATEGORIES = 40;

async function getSiteCaptureStatus() {
  const { siteCaptureStatus } = await chrome.storage.local.get("siteCaptureStatus");
  return siteCaptureStatus || { running: false, catTotal: 0, catDone: 0, failed: 0, currentCategory: "", error: "", lastError: "" };
}

async function setSiteCaptureStatus(patch) {
  const current = await getSiteCaptureStatus();
  await chrome.storage.local.set({ siteCaptureStatus: { ...current, ...patch } });
}

function waitForTabComplete(tabId, timeoutMs = 20000) {
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(listener);
      resolve();
    };
    const listener = (id, info) => {
      if (id === tabId && info.status === "complete") finish();
    };
    chrome.tabs.onUpdated.addListener(listener);
    setTimeout(finish, timeoutMs); // 일부 사이트는 "complete" 가 끝까지 안 와서 보험으로 둠
  });
}

// 스크롤로 섹션이 "드러나는"(reveal) 애니메이션을 쓰는 페이지는, 스크롤을 해서 요소가 화면에
// 들어와도 실제로 다 보이기까지 트랜지션 시간(보통 0.3~1초)이 더 걸린다 — 그 시간만큼 기다리는
// 대신, 모든 트랜지션·애니메이션 길이를 사실상 0으로 강제해서 "끝난 상태"가 즉시 적용되게 한다
// (스크린샷 자동화 도구들이 흔히 쓰는 방식). 실제 스크롤 위치에 반응하는 로직(IntersectionObserver
// 등) 자체는 그대로 작동하고, 그 반응이 눈에 보이기까지 걸리는 "시간"만 없앤다.
//
// 이것만으로 안 되고, 캡처 결과에 "위·아래는 제대로 나오는데 중간이 통째로 비는" 패턴이
// 계속되는 건 타이밍 문제가 아니라 CSS `content-visibility: auto` 때문일 가능성이 높다 — 요즘
// 성능 최적화로 많이 쓰는 속성인데, 화면에서 먼 영역은 브라우저가 아예 렌더링 자체를 건너뛴다.
// captureBeyondViewport(화면보다 훨씬 큰 영역을 한 번에 캡처)로 찍을 때 특히 이 문제가 알려져
// 있어서(퍼핏티어 등 다른 전체 페이지 캡처 도구에서도 같은 증상이 보고됨), 모든 요소에
// `content-visibility: visible` 을 강제로 덮어써 건너뛰지 못하게 한다. 더불어 <img loading="lazy">
// 처럼 "화면 근처에서만" 불러오는 네이티브 지연 로딩도 강제로 즉시 로드되게 바꾼다.
// 실제 오류로 확인됨(2026-12): "Cannot access contents of url ... Extension manifest must
// request permission to access this host." — chrome.scripting.* 와 chrome.tabs.captureVisibleTab
// 은 host_permissions 에 없는 임의 사이트에서는 "사용자가 방금 툴바를 눌러 활성화한 탭"에만 쓸 수
// 있다. "모든카테고리 전체캡처"의 캡처용 탭은 확장프로그램이 스스로 여는 탭이라 이 조건을 못
// 만족해서, 스크롤·CSS 주입 등 chrome.scripting 을 쓰던 모든 단계가 조용히 거부되고 있었다.
// 그래서 이 탭에 대한 조작은 전부 chrome.debugger(CDP)의 Runtime.evaluate 로 바꾼다 — debugger
// 권한은 host_permissions 와 무관하게 어느 탭에나 쓸 수 있다(이미 Page.setWebLifecycleState 에서
// 문제없이 쓰고 있던 것과 같은 권한).
async function debuggerEvaluate(tabId, expression) {
  const res = await chrome.debugger.sendCommand({ tabId }, "Runtime.evaluate", {
    expression,
    awaitPromise: true,
    returnByValue: true,
  });
  if (res.exceptionDetails) {
    const ex = res.exceptionDetails;
    throw new Error((ex.exception && ex.exception.description) || ex.text || "evaluate_error");
  }
  return res.result ? res.result.value : undefined;
}

async function disableAnimationsForCapture(tabId) {
  try {
    await debuggerEvaluate(
      tabId,
      `(function(){
        var s = document.createElement('style');
        s.textContent = '*, *::before, *::after { animation-duration: 0.001s !important; animation-delay: 0s !important; transition-duration: 0.001s !important; transition-delay: 0s !important; scroll-behavior: auto !important; content-visibility: visible !important; contain-intrinsic-size: auto !important; contain: none !important; }';
        document.documentElement.appendChild(s);
        document.querySelectorAll('img[loading="lazy"]').forEach(function(img){ img.loading = 'eager'; });
        document.querySelectorAll('iframe[loading="lazy"]').forEach(function(f){ f.loading = 'eager'; });
      })()`
    );
  } catch (err) {
    // 실패해도 캡처 자체는 계속 시도
  }
}

// 팝업 배너·안내 위젯(화면에 고정되어 떠 있는 것)이나 sticky 헤더는 스크롤해도 화면에 그대로
// 남아있어서, 스크롤+이어붙이기 방식에서는 구간마다 똑같이 다시 찍혀서 캡처 중간중간에 반복
// 등장하거나, 심지어 그 뒤의 실제 본문을 통째로 가린 채 매 구간 똑같은 모습만 찍히는 경우도
// 있었다(실제 스크린샷으로 확인됨 — "홈페이지 진단" 안내 팝업이 화면 전체를 가린 채 계속
// 반복 캡처됨). 깔끔한 한 장짜리 캡처를 위해, 캡처 시작 전에 position:fixed/sticky 요소를
// 전부 숨겨서 처음부터 끝까지 나오지 않게 한다.
async function removeOverlaysForCapture(tabId) {
  try {
    await debuggerEvaluate(
      tabId,
      `(function(){
        document.querySelectorAll('*').forEach(function(el){
          var cs = getComputedStyle(el);
          if (cs.position === 'fixed' || cs.position === 'sticky') {
            el.style.setProperty('display', 'none', 'important');
          }
        });
      })()`
    );
  } catch (err) {
    // 실패해도 캡처 자체는 계속 시도
  }
}

async function triggerLazyLoad(tabId) {
  // 스크롤해야만 나오는 화면(지연 로딩, 스크롤 reveal 애니메이션, 무한스크롤 추가 로딩) 대비:
  // 끝까지 천천히 내리면서 구간마다 충분히 기다리고, 그 사이 페이지 길이가 더 늘어났으면
  // (무한스크롤처럼 계속 추가되는 경우) 늘어난 만큼 다시 내리는 걸 최대 3번까지 반복한다.
  // 그래도 못 잡는 극단적인 무한스크롤 페이지는 한계가 있을 수 있다.
  try {
    await debuggerEvaluate(
      tabId,
      `(async function(){
        const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
        let lastHeight = 0;
        for (let pass = 0; pass < 3; pass++) {
          const height = document.body ? document.body.scrollHeight : 0;
          const step = Math.max(300, Math.floor(window.innerHeight * 0.7) || 300);
          for (let y = 0; y < height; y += step) {
            window.scrollTo(0, y);
            await sleep(500);
          }
          window.scrollTo(0, document.body.scrollHeight);
          await sleep(1200);
          const newHeight = document.body ? document.body.scrollHeight : 0;
          if (newHeight <= lastHeight) break;
          lastHeight = newHeight;
        }
        window.scrollTo(0, 0);
        await sleep(400);
      })()`
    );
  } catch (err) {
    // 스크롤 실패해도 캡처 자체는 계속 시도
  }
}

// "위·아래는 나오는데 중간은 통째로 빈" 증상이 content-visibility 등을 고쳐도 한 치의 변화 없이
// 똑같이 반복돼서, 원인을 페이지 쪽이 아니라 캡처 방식 자체(CDP의 captureBeyondViewport — 화면보다
// 훨씬 큰 영역을 가상으로 늘려서 한 번에 캡처하는 기능)로 의심하게 됐다. 이 기능은 아주 긴
// 페이지에서 중간 영역이 비거나 깨지는 알려진 한계가 있다(다른 전체 페이지 캡처 도구들에서도
// 보고됨). 그래서 사람이 직접 스크롤하면서 한 화면씩 캡처하는 것과 똑같이, 실제로 스크롤 위치를
// 옮겨가며 "지금 화면에 보이는 부분만"(clip 없는 Page.captureScreenshot) 한 장씩 찍고, 이어
// 붙인다 — 다만 이어 붙이는 작업(캔버스)은 이 탭에서 chrome.scripting 으로 할 수 없으니(위 설명),
// base64 캡처 조각들을 백그라운드로 가져와 서비스 워커 자체의 OffscreenCanvas 로 합친다(페이지에
// 전혀 접근할 필요가 없는 방식이라 권한 문제와 무관하다).
async function captureFullPage(tabId) {
  const metrics = await debuggerEvaluate(
    tabId,
    `({
      total: Math.max(document.body ? document.body.scrollHeight : 0, document.documentElement.scrollHeight),
      viewport: window.innerHeight,
      width: window.innerWidth,
    })`
  );
  const { total, viewport } = metrics || {};
  if (!total || !viewport) throw new Error("no_metrics");

  const segments = [];
  let y = 0;
  let guard = 0;
  while (y < total && guard < 60) {
    guard++;
    const actualY = await debuggerEvaluate(tabId, `(function(){ window.scrollTo(0, ${y}); return window.scrollY; })()`);
    await new Promise((resolve) => setTimeout(resolve, 350)); // 스크롤 직후 페인트 안정화 대기
    const shot = await chrome.debugger.sendCommand({ tabId }, "Page.captureScreenshot", { format: "png" });
    segments.push({ y: actualY, dataUrl: `data:image/png;base64,${shot.data}` });
    if (actualY + viewport >= total) break; // 이미 맨 아래까지 찍었으면 끝
    y += viewport;
  }

  return stitchSegments(segments, viewport, total);
}

// base64 PNG 조각들을 서비스 워커 자체의 OffscreenCanvas 로 이어 붙인다 — 어느 탭에도 접근하지
// 않으므로 host_permissions/activeTab 제약과 무관하다.
async function stitchSegments(segments, viewportCssHeight, totalCssHeight) {
  if (!segments.length) throw new Error("no_segments");
  const bitmaps = [];
  for (const seg of segments) {
    const res = await fetch(seg.dataUrl);
    const blob = await res.blob();
    bitmaps.push({ bitmap: await createImageBitmap(blob), y: seg.y });
  }
  const scale = bitmaps[0].bitmap.height / viewportCssHeight;
  const canvasWidth = bitmaps[0].bitmap.width;
  const canvasHeight = Math.max(1, Math.round(totalCssHeight * scale));
  const canvas = new OffscreenCanvas(canvasWidth, canvasHeight);
  const ctx = canvas.getContext("2d");
  for (const { bitmap, y } of bitmaps) {
    ctx.drawImage(bitmap, 0, Math.round(y * scale));
  }
  const blob = await canvas.convertToBlob({ type: "image/png" });
  const buf = await blob.arrayBuffer();
  const bytes = new Uint8Array(buf);
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

async function startSiteCapture(siteLabel, categories) {
  if (siteCaptureRunning) return { ok: false, reason: "already_running" };
  const cats = (Array.isArray(categories) ? categories : []).slice(0, SITE_CAPTURE_MAX_CATEGORIES);
  if (cats.length === 0) return { ok: false, reason: "no_categories" };

  siteCaptureRunning = true;
  await setSiteCaptureStatus({
    running: true,
    catTotal: cats.length,
    catDone: 0,
    failed: 0,
    currentCategory: "",
    error: "",
    lastError: "",
  });

  const siteFolder = sanitizeForFilename(siteLabel) || "사이트";
  let catDone = 0;
  let failed = 0;
  const captureWinRef = { windowId: null, tabId: null };

  try {
    for (let i = 0; i < cats.length; i++) {
      const cat = cats[i];
      await setSiteCaptureStatus({ currentCategory: cat.label });
      // 백그라운드 탭(active:false)은 크롬이 리소스 절약을 위해 렌더링을 미루거나, 스크롤 reveal
      // 애니메이션처럼 "화면에 보여야" 트리거되는 내용이 안 뜨는 문제가 있어서(실제로 확인됨 —
      // 사용자가 직접 찍은 스크린샷과 달리 본문 아래쪽이 통째로 빈 채로 캡처됨), 네이버 지도
      // 수집 기능과 같은 방식으로 포커스 없는 작은 창에서 열고, CDP로 한 번 더 "백그라운드
      // 취급하지 말라"고 지시한다.
      if (!captureWinRef.tabId) {
        // 일반적인 데스크톱 화면 너비로 열어야 실제로 보던 것과 같은 레이아웃으로 캡처된다
        // (기본값 420px 는 모바일 폭이라, 이 용도로는 너무 좁다).
        const w = await openUnfocusedWindow(cat.url, 1440, 900);
        captureWinRef.windowId = w.windowId;
        captureWinRef.tabId = w.tabId;
      } else {
        await chrome.tabs.update(captureWinRef.tabId, { url: cat.url });
      }
      await waitForTabComplete(captureWinRef.tabId);
      await forceTabActive(captureWinRef.tabId);
      await new Promise((resolve) => setTimeout(resolve, 1000)); // 페이지 안정화 대기

      // disableAnimationsForCapture/triggerLazyLoad/captureFullPage 는 전부 이미 붙어있는
      // chrome.debugger 세션을 그대로 쓰는 전제라, 여기서 한 번 붙여서 셋 다 같이 쓰고 끝에 뗀다.
      await chrome.debugger.attach({ tabId: captureWinRef.tabId }, "1.3");
      try {
        await disableAnimationsForCapture(captureWinRef.tabId);
        await removeOverlaysForCapture(captureWinRef.tabId);
        await triggerLazyLoad(captureWinRef.tabId);

        try {
          const base64 = await captureFullPage(captureWinRef.tabId);
          const catFolder = sanitizeForFilename(cat.label) || `카테고리${catDone + 1}`;
          const filename = `모든카테고리 전체캡처/${siteFolder}/${catFolder}.png`;
          await chrome.downloads.download({ url: `data:image/png;base64,${base64}`, filename, saveAs: false });
        } catch (err) {
          console.error("모든카테고리 전체캡처: 캡처 실패", cat.label, err && err.message, err);
          failed++;
          await setSiteCaptureStatus({ lastError: `${cat.label}: ${(err && err.message) || "알 수 없는 오류"}` });
        }
      } finally {
        try {
          await chrome.debugger.detach({ tabId: captureWinRef.tabId });
        } catch (err) {
          // 이미 떨어져 있으면 무시
        }
      }
      catDone++;
      await setSiteCaptureStatus({ catDone, failed });
    }
  } finally {
    await closeUnfocusedWindow(captureWinRef.windowId);
  }

  siteCaptureRunning = false;
  await setSiteCaptureStatus({ running: false, failed, currentCategory: "" });
  return { ok: true };
}

// ---------- 사이트 메타정보 가져오기 ----------
// "카테고리 찾기" 결과를 그대로 써서, 각 카테고리 페이지의 <head> 안 정보(메타태그 전체, Open
// Graph, Twitter Card, canonical/favicon 등 링크 태그, 구조화 데이터 JSON-LD, 제목/언어/문자셋)를
// 모아 사람이 읽기 쉬운 텍스트 파일로 저장한다. 이미지 다운로드와 마찬가지로 탭을 새로 열거나
// 화면을 조작하지 않고, 원본 탭 안에서 fetch 로 그 페이지의 HTML만 받아와 읽는다 — 그래서
// 자바스크립트가 나중에 끼워 넣는 메타태그(JS 삽입형)는 못 읽을 수 있다는 한계가 있다.
let metaCollectRunning = false;
const META_COLLECT_MAX_CATEGORIES = 40;

async function getMetaCollectStatus() {
  const { metaCollectStatus } = await chrome.storage.local.get("metaCollectStatus");
  return metaCollectStatus || { running: false, catTotal: 0, catDone: 0, failed: 0, currentCategory: "", error: "" };
}

async function setMetaCollectStatus(patch) {
  const current = await getMetaCollectStatus();
  await chrome.storage.local.set({ metaCollectStatus: { ...current, ...patch } });
}

async function fetchPageMeta(tabId, pageUrl) {
  try {
    const injected = await chrome.scripting.executeScript({
      target: { tabId },
      func: (url) => {
        return fetch(url)
          .then((r) => (r.ok ? r.text() : ""))
          .then((html) => {
            if (!html) return null;
            const doc = new DOMParser().parseFromString(html, "text/html");
            const metas = [...doc.querySelectorAll("meta")].map((m) => {
              const obj = {};
              for (const attr of m.attributes) obj[attr.name] = attr.value;
              return obj;
            });
            const linkRels = ["canonical", "alternate", "icon", "shortcut icon", "apple-touch-icon", "manifest"];
            const links = [...doc.querySelectorAll("link[rel]")]
              .map((l) => ({
                rel: (l.getAttribute("rel") || "").toLowerCase(),
                href: l.getAttribute("href") || "",
                type: l.getAttribute("type") || "",
                hreflang: l.getAttribute("hreflang") || "",
              }))
              .filter((l) => linkRels.includes(l.rel));
            const jsonLd = [...doc.querySelectorAll('script[type="application/ld+json"]')]
              .map((s) => (s.textContent || "").trim())
              .filter(Boolean);
            const charsetMeta = doc.querySelector("meta[charset]");
            return {
              url,
              title: (doc.querySelector("title") || {}).textContent || "",
              lang: doc.documentElement.getAttribute("lang") || "",
              charset: charsetMeta ? charsetMeta.getAttribute("charset") : "",
              metas,
              links,
              jsonLd,
            };
          })
          .catch(() => null);
      },
      args: [pageUrl],
    });
    return (injected && injected[0] && injected[0].result) || null;
  } catch (err) {
    return null;
  }
}

function formatMetaText(info, cat) {
  const lines = [];
  lines.push(`카테고리: ${cat.label}`);
  lines.push(`주소: ${info.url}`);
  lines.push(`제목(title): ${info.title || "(없음)"}`);
  lines.push(`언어(lang): ${info.lang || "(없음)"}`);
  lines.push(`문자셋(charset): ${info.charset || "(없음)"}`);
  lines.push("");

  const isOg = (m) => (m.property || "").toLowerCase().startsWith("og:");
  const isTwitter = (m) => (m.name || "").toLowerCase().startsWith("twitter:");
  const basic = info.metas.filter((m) => m.name && !isTwitter(m));
  const og = info.metas.filter(isOg);
  const twitter = info.metas.filter(isTwitter);

  lines.push("[기본 메타태그]");
  if (basic.length) basic.forEach((m) => lines.push(`${m.name}: ${m.content || ""}`));
  else lines.push("(없음)");
  lines.push("");

  lines.push("[Open Graph]");
  if (og.length) og.forEach((m) => lines.push(`${m.property}: ${m.content || ""}`));
  else lines.push("(없음)");
  lines.push("");

  lines.push("[Twitter Card]");
  if (twitter.length) twitter.forEach((m) => lines.push(`${m.name}: ${m.content || ""}`));
  else lines.push("(없음)");
  lines.push("");

  lines.push("[링크 태그 (canonical / favicon / 다국어 alternate 등)]");
  if (info.links.length) {
    info.links.forEach((l) => lines.push(`${l.rel}: ${l.href}${l.type ? " (" + l.type + ")" : ""}${l.hreflang ? " [" + l.hreflang + "]" : ""}`));
  } else lines.push("(없음)");

  if (info.jsonLd.length) {
    lines.push("");
    lines.push("[구조화 데이터 (JSON-LD)]");
    info.jsonLd.forEach((j, i) => {
      lines.push(`--- JSON-LD #${i + 1} ---`);
      lines.push(j);
    });
  }

  lines.push("");
  lines.push("[메타태그 원본 전체 (위 분류에 없는 것 포함, 모든 속성 그대로)]");
  info.metas.forEach((m) => {
    const attrs = Object.entries(m)
      .map(([k, v]) => `${k}="${v}"`)
      .join(" ");
    lines.push(`<meta ${attrs}>`);
  });

  return lines.join("\n");
}

async function startMetaCollect(tabId, siteLabel, categories) {
  if (metaCollectRunning) return { ok: false, reason: "already_running" };
  const cats = (Array.isArray(categories) ? categories : []).slice(0, META_COLLECT_MAX_CATEGORIES);
  if (cats.length === 0) return { ok: false, reason: "no_categories" };

  metaCollectRunning = true;
  await setMetaCollectStatus({
    running: true,
    catTotal: cats.length,
    catDone: 0,
    failed: 0,
    currentCategory: "",
    error: "",
  });

  const siteFolder = sanitizeForFilename(siteLabel) || "사이트";
  let catDone = 0;
  let failed = 0;

  for (const cat of cats) {
    await setMetaCollectStatus({ currentCategory: cat.label });
    const info = await fetchPageMeta(tabId, cat.url);
    if (info) {
      const catFolder = sanitizeForFilename(cat.label) || `카테고리${catDone + 1}`;
      const text = formatMetaText(info, cat);
      const filename = `사이트메타정보/${siteFolder}/${catFolder}.txt`;
      const dataUrl = "data:text/plain;charset=utf-8," + encodeURIComponent(text);
      try {
        await chrome.downloads.download({ url: dataUrl, filename, saveAs: false });
      } catch (err) {
        failed++;
      }
    } else {
      failed++;
    }
    catDone++;
    await setMetaCollectStatus({ catDone, failed });
  }

  metaCollectRunning = false;
  await setMetaCollectStatus({ running: false, failed, currentCategory: "" });
  return { ok: true };
}

// ---------- 네이버 지도 검색결과 인스타그램 수집 (베타) ----------
// 키워드를 여러 개 주면, 하나씩 네이버 지도에서 검색해 왼쪽 목록을 끝까지 스크롤하며(키워드당
// 최대 300곳) 업체마다 상호명·인스타그램 계정을 모은다. 전용 백그라운드 탭 2개(목록용 1개 +
// 상세정보 열람용 1개)를 써서 사용자가 보던 탭은 전혀 건드리지 않고, 끝나면 둘 다 닫는다.
//
// 목록 항목의 실제 마크업(사용자가 보내준 실제 <li> outerHTML, 2026-12 확인)을 보면 모든 링크가
// href="#" 라 href 로는 업체를 구분할 수 없고, 대신 data-nlog-params="{...,"place_id":"123",...}"
// 속성에 업체ID가 들어있다(사진/주소/출발·도착 버튼 등 항목 안 여러 요소가 같은 place_id 를
// 공유) — 그래서 "/place/숫자" href 를 찾던 이전 버전은 사실상 아무것도 못 찾고 있었다.
// 이제 각 업체를 클릭해서 여는 대신, place_id 로 바로 상세정보 URL(map.naver.com/p/entry/place/<id>)
// 을 만들어 상세용 탭에서 직접 열기 때문에 — "목록의 어느 요소가 진짜 클릭 가능한지" 자체를
// 더 이상 알 필요가 없다. 업체를 열 때마다 직전 탭에 남아있던 탭("리뷰"/"사진" 등)이 아니라
// 인스타그램 링크가 있는 "홈" 탭을 명시적으로 클릭한 뒤 읽는다.
let naverPlaceSearchRunning = false;
let naverPlaceSearchStop = false;
const NAVER_PLACE_SEARCH_MAX_PER_KEYWORD = 300; // 키워드 1개당 최대 수집 개수
const NAVER_PLACE_SEARCH_MAX_KEYWORDS = 30; // 한 번에 처리할 키워드 최대 개수
const NAVER_PLACE_SEARCH_STABLE_LIMIT = 4; // 스크롤해도 새 항목이 이만큼 연속으로 안 늘면 그 키워드는 끝으로 간주

async function getNaverPlaceSearchStatus() {
  const { naverPlaceSearchStatus } = await chrome.storage.local.get("naverPlaceSearchStatus");
  return (
    naverPlaceSearchStatus || {
      running: false,
      collected: 0,
      keywordDone: 0,
      keywordTotal: 0,
      currentKeyword: "",
      error: "",
    }
  );
}

async function setNaverPlaceSearchStatus(patch) {
  const current = await getNaverPlaceSearchStatus();
  await chrome.storage.local.set({ naverPlaceSearchStatus: { ...current, ...patch } });
}

// place_id 기준으로 "지금까지 쌓인 전체 결과" 안에서 중복을 걸러낸다 — 여러 키워드에 같은
// 업체가 겹쳐 나와도(예: "강남 법률사무소"와 "강남역 변호사"), 한 번만 저장된다.
async function appendNaverPlaceSearchResults(rows) {
  const { naverPlaceSearchResults } = await chrome.storage.local.get("naverPlaceSearchResults");
  const list = Array.isArray(naverPlaceSearchResults) ? naverPlaceSearchResults : [];
  const seen = new Set(list.map((r) => r.placeId));
  let added = 0;
  rows.forEach((r) => {
    if (seen.has(r.placeId)) return;
    seen.add(r.placeId);
    list.push(r);
    added++;
  });
  await chrome.storage.local.set({ naverPlaceSearchResults: list });
  return added;
}

// 모든 프레임에서 data-nlog-params 안의 place_id 를 찾아, 가장 많이 가진 프레임을 "목록 프레임"으로 본다.
async function scanPlaceListFrames(tabId) {
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: () => {
        const seen = new Set();
        const ids = [];
        document.querySelectorAll("[data-nlog-params]").forEach((el) => {
          const raw = el.getAttribute("data-nlog-params") || "";
          const m = raw.match(/"place_id":"(\d+)"/);
          if (!m || seen.has(m[1])) return;
          seen.add(m[1]);
          ids.push(m[1]);
        });
        return ids;
      },
    });
  } catch (err) {
    return null;
  }
  let best = null;
  for (const r of results) {
    if (Array.isArray(r.result) && (!best || r.result.length > best.ids.length)) {
      best = { frameId: r.frameId, ids: r.result };
    }
  }
  return best && best.ids.length ? best : null;
}

async function scrollPlaceListFrame(tabId, frameId) {
  try {
    await chrome.scripting.executeScript({
      target: { tabId, frameIds: [frameId] },
      func: () => {
        // "문서 전체에서 가장 스크롤 가능한 요소를 찾는" 방식은 목록과 무관한 엉뚱한
        // 요소(지도 타일, 숨겨진 영역 등)를 집어서 실제로는 목록이 안 내려가는 문제가
        // 있었다. 대신 실제 목록 항목(data-nlog-params 가 붙은 요소)에서 시작해 조상
        // 쪽으로 올라가며 "스크롤되는 조상"을 찾는다 — 구글 리뷰 자동 스크롤과 같은 방식.
        const findScrollableAncestor = (el) => {
          let node = el ? el.parentElement : null;
          while (node && node !== document.body && node !== document.documentElement) {
            const style = window.getComputedStyle(node);
            if (/(auto|scroll)/.test(style.overflowY) && node.scrollHeight > node.clientHeight + 2) return node;
            node = node.parentElement;
          }
          return null;
        };
        const items = document.querySelectorAll("[data-nlog-params]");
        const last = items[items.length - 1];
        const container = last ? findScrollableAncestor(last) : null;
        const target = container || document.scrollingElement || document.documentElement;
        target.scrollTop = target.scrollHeight;
      },
    });
  } catch (err) {
    // 스크롤 실패해도 계속 진행 (이미 다 불러온 상태일 수 있음)
  }
}

// 모든 프레임을 뒤져, "상세정보처럼 보이는" 프레임 하나를 찾아 정보를 읽어온다.
// map.naver.com 상세정보 주소를 새로 열면, 브라우저의 "로딩 완료"(waitForTabComplete)는
// 금방 와도 실제 업체 이름·링크 같은 내용은 그 뒤에 한 번 더(클라이언트 쪽 API 호출로) 채워진다.
// 고정 시간만 기다리면 느린 경우엔 내용이 비어있는 채로 읽혀서(실제로 "상호명"이 전부
// 페이지 기본 제목인 "네이버지도"로만 찍히는 문제가 있었다), 실제로 내용이 나타날 때까지
// 짧은 간격으로 반복 확인한다. (h1/h2 제목 태그가 실제로 있는지 확인되지 않았어서, 그걸
// 필수 조건으로 걸지 않고 — 링크/본문 신호, 또는 document.title 이 기본값에서 바뀌었는지로 판단한다.)
async function waitForPlaceDetailReady(tabId, timeoutMs = 7000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    let results;
    try {
      results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: () => {
          const bodyText = document.body ? document.body.innerText : "";
          const hasSignal =
            !!document.querySelector('a[href*="instagram.com"], a[href*="facebook.com"], a[href*="blog.naver.com"]') ||
            /예약|길찾기|영업시간/.test(bodyText);
          const titleChanged = !!document.title && document.title.trim() !== "" && document.title.trim() !== "네이버지도";
          return hasSignal || titleChanged;
        },
      });
    } catch (err) {
      results = [];
    }
    if (results.some((r) => r.result)) return true;
    await new Promise((resolve) => setTimeout(resolve, 400));
  }
  return false;
}

async function extractPlaceDetailAnyFrame(tabId) {
  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: async () => {
        // 업체를 바꿔 열어도 이전에 보고 있던 탭("리뷰"/"사진" 등)이 그대로 유지되는 경우가
        // 있어서, 인스타그램 등 링크가 있는 "홈" 탭을 매번 명시적으로 눌러준다. 이미 홈이어도
        // 다시 눌러서 해될 건 없으므로, 찾았으면 조건 없이 클릭한다.
        const tabCandidates = Array.from(document.querySelectorAll('a, button, [role="tab"], li'));
        const homeTab = tabCandidates.find((el) => (el.textContent || "").trim() === "홈");
        if (homeTab) {
          homeTab.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
          await new Promise((r) => setTimeout(r, 500));
        }

        const bodyText = document.body ? document.body.innerText : "";
        const hasSocial = document.querySelector(
          'a[href*="instagram.com"], a[href*="facebook.com"], a[href*="blog.naver.com"]'
        );
        const looksLikeDetail = !!hasSocial || /예약|길찾기|영업시간|리뷰\s*\d/.test(bodyText);
        if (!looksLikeDetail) return null;

        // 실제 페이지에서 확인된 마크업(2026-12, "홈페이지/블로그/인스타그램/페이스북" 링크 묶음
        // 전체를 사용자가 보내준 실제 outerHTML로 확인):
        //   <a href="https://www.lawfirmbaruda.com" data-nlog-area="plc_btp.url" ...>https://...</a>
        //   <a href="https://blog.naver.com/<핸들>" data-nlog-area="plc_btp.channel" ...>블로그</a>
        //   <a href="https://www.instagram.com/<핸들>" data-nlog-area="plc_btp.channel" ...>인스타그램</a>
        //   <a href="https://www.facebook.com/<핸들>" data-nlog-area="plc_btp.channel" ...>페이스북</a>
        // data-nlog-area 는 네이버가 분석용으로 붙이는 의미 있는 속성이라(빌드마다 바뀌는 해시형
        // 클래스명보다) 더 안정적일 걸로 보고 우선 사용하고, 혹시 값이 바뀌어도 href 패턴으로 다시 찾는다.
        const pickByHref = (hrefIncludes) => {
          const el =
            document.querySelector(`a[data-nlog-area="plc_btp.channel"][href*="${hrefIncludes}"]`) ||
            document.querySelector(`a[href*="${hrefIncludes}"]`);
          return el ? el.getAttribute("href") || "" : "";
        };
        const websiteEl = document.querySelector('a[data-nlog-area="plc_btp.url"]');
        const website = websiteEl ? websiteEl.getAttribute("href") || "" : "";
        const blog = pickByHref("blog.naver.com");
        const instagram = pickByHref("instagram.com");
        const facebook = pickByHref("facebook.com");
        const handleMatch = instagram.match(/instagram\.com\/([^/?#]+)/i);
        const instagramHandle = handleMatch ? handleMatch[1] : "";

        const titleEl = document.querySelector("h1, h2");
        const name = (titleEl && titleEl.textContent.trim()) || (document.title || "").split(":")[0].trim();

        return {
          name,
          website,
          blog,
          instagram,
          instagramHandle,
          facebook,
          url: location.href,
        };
      },
    });
  } catch (err) {
    return null;
  }
  for (const r of results) {
    if (r.result) return r.result;
  }
  return null;
}

// 키워드 하나에 대해: listTabId 의 목록을 끝까지 스크롤하며 place_id 를 모으고,
// 새로 찾은 업체마다 detailWinRef 의 탭을 그 업체의 상세정보 URL로 옮겨서 읽는다.
// (상세용 탭은 매번 새로 열지 않고 하나를 계속 재사용 — chrome.tabs.update 로 주소만 바꿈)
// 세 번의 독립적인 수정(대기시간 연장, 주소 형식 교체, 폴링 완화)이 전부 똑같이
// "내용이 안 뜸"으로 실패한 걸 보고, 더 근본적인 원인으로 의심되는 걸 고친다:
// chrome.tabs.create({active:false}) 로 연 "백그라운드 탭"은 브라우저가 리소스 절약을 위해
// 렌더링을 미루거나, 네이버 지도처럼 지도(캔버스/WebGL)를 쓰는 무거운 앱 자체가
// "화면에 보이지 않음(document.visibilityState==='hidden')"을 감지해 내용 채우기를
// 미룰 수 있다. active:true 로 열면 사용자 작업을 계속 가로채게 되니, 대신 "그 탭만 보면
// 화면에 보이는(visible) 상태지만, 사용자 창은 그대로 두는" 별도의 작고 포커스 안 주는
// 창(window)에 열어서 — 페이지 입장에선 평소와 똑같이 보이게 한다.
async function openUnfocusedWindow(url, width = 420, height = 320) {
  const win = await chrome.windows.create({ url, focused: false, type: "popup", width, height, left: 0, top: 0 });
  const tab = win && Array.isArray(win.tabs) ? win.tabs[0] : null;
  return { windowId: win ? win.id : null, tabId: tab ? tab.id : null };
}

// 포커스 없는 창으로 옮긴 뒤에도 내용이 안 떴을 경우를 대비한 추가 안전장치: 크롬 개발자도구
// 프로토콜(CDP, "모든카테고리 전체캡처"에서 이미 쓰는 chrome.debugger)에는 바로 이 상황("백그라운드
// 취급을 받아 멈춰있는 탭을 정상 취급하게 강제")을 위한 전용 명령(Page.setWebLifecycleState)이
// 있다. 매 네비게이션 직후 짧게 붙었다 떼는 식으로 호출해, 실패해도(디버거 거부 등) 조용히 넘어간다.
async function forceTabActive(tabId) {
  try {
    await chrome.debugger.attach({ tabId }, "1.3");
    await chrome.debugger.sendCommand({ tabId }, "Page.enable");
    await chrome.debugger.sendCommand({ tabId }, "Page.setWebLifecycleState", { state: "active" });
  } catch (err) {
    // 이미 붙어있거나 거부되어도 나머지 흐름은 계속 진행
  } finally {
    try {
      await chrome.debugger.detach({ tabId });
    } catch (err) {
      // 이미 떨어져 있으면 무시
    }
  }
}

async function closeUnfocusedWindow(windowId) {
  if (!windowId) return;
  try {
    await chrome.windows.remove(windowId);
  } catch (err) {
    // 이미 사용자가 닫았으면 무시
  }
}

async function collectForKeyword(listTabId, detailWinRef, keyword) {
  const doneIds = new Set();
  let stableRounds = 0;

  while (doneIds.size < NAVER_PLACE_SEARCH_MAX_PER_KEYWORD && stableRounds < NAVER_PLACE_SEARCH_STABLE_LIMIT) {
    if (naverPlaceSearchStop) break;

    const probe = await scanPlaceListFrames(listTabId);
    const ids = (probe && probe.ids) || [];
    const newIds = ids.filter((id) => !doneIds.has(id));

    if (newIds.length === 0) {
      if (probe) await scrollPlaceListFrame(listTabId, probe.frameId);
      await new Promise((resolve) => setTimeout(resolve, 900));
      stableRounds++;
      continue;
    }
    stableRounds = 0;

    for (const id of newIds) {
      if (naverPlaceSearchStop || doneIds.size >= NAVER_PLACE_SEARCH_MAX_PER_KEYWORD) break;
      doneIds.add(id);

      // 사용자가 실제로 보내준 동작하는 주소 형식(최초 메시지의 URL, 2026-12 확인)을 그대로 따른다.
      // "/p/entry/place/<id>" 단독 주소로는 상세 내용이 끝까지 렌더링되지 않는 문제가 있었는데,
      // 검색 키워드 경로를 같이 포함하고 placePath=/home 으로 "홈" 탭을 지정해서 여는 이 형식은
      // 실제로 인스타그램 링크까지 보여주는 걸로 확인된 주소다.
      const entryUrl = `https://map.naver.com/p/search/${encodeURIComponent(keyword)}/place/${id}?placePath=${encodeURIComponent(
        "/home"
      )}`;
      if (!detailWinRef.tabId) {
        const w = await openUnfocusedWindow(entryUrl);
        detailWinRef.windowId = w.windowId;
        detailWinRef.tabId = w.tabId;
      } else {
        await chrome.tabs.update(detailWinRef.tabId, { url: entryUrl });
      }
      await waitForTabComplete(detailWinRef.tabId);
      await forceTabActive(detailWinRef.tabId);
      await waitForPlaceDetailReady(detailWinRef.tabId);
      await new Promise((resolve) => setTimeout(resolve, 300)); // 내용이 막 나타난 직후의 짧은 추가 렌더링 대비

      const info = await extractPlaceDetailAnyFrame(detailWinRef.tabId);
      if (info) await appendNaverPlaceSearchResults([{ placeId: id, keyword, ...info }]);

      const st = await getNaverPlaceSearchStatus();
      await setNaverPlaceSearchStatus({ collected: (st.collected || 0) + 1 });
      await new Promise((resolve) => setTimeout(resolve, 250));
    }

    if (naverPlaceSearchStop) break;
    await scrollPlaceListFrame(listTabId, probe.frameId);
    await new Promise((resolve) => setTimeout(resolve, 700));
  }
}

async function startNaverPlaceSearchCollection(keywords) {
  if (naverPlaceSearchRunning) return { ok: false, reason: "already_running" };
  const kws = (Array.isArray(keywords) ? keywords : [])
    .map((k) => String(k || "").trim())
    .filter(Boolean)
    .slice(0, NAVER_PLACE_SEARCH_MAX_KEYWORDS);
  if (kws.length === 0) return { ok: false, reason: "no_keywords" };

  naverPlaceSearchRunning = true;
  naverPlaceSearchStop = false;
  await setNaverPlaceSearchStatus({
    running: true,
    collected: 0,
    keywordDone: 0,
    keywordTotal: kws.length,
    currentKeyword: "",
    error: "",
  });

  const listWinRef = { windowId: null, tabId: null };
  const detailWinRef = { windowId: null, tabId: null };

  try {
    for (const keyword of kws) {
      if (naverPlaceSearchStop) break;
      await setNaverPlaceSearchStatus({ currentKeyword: keyword });

      const searchUrl = `https://map.naver.com/p/search/${encodeURIComponent(keyword)}`;
      if (!listWinRef.tabId) {
        const w = await openUnfocusedWindow(searchUrl);
        listWinRef.windowId = w.windowId;
        listWinRef.tabId = w.tabId;
      } else {
        await chrome.tabs.update(listWinRef.tabId, { url: searchUrl });
      }
      await waitForTabComplete(listWinRef.tabId);
      await forceTabActive(listWinRef.tabId);
      await new Promise((resolve) => setTimeout(resolve, 1200));

      await collectForKeyword(listWinRef.tabId, detailWinRef, keyword);

      const st = await getNaverPlaceSearchStatus();
      await setNaverPlaceSearchStatus({ keywordDone: (st.keywordDone || 0) + 1 });
    }
  } finally {
    await closeUnfocusedWindow(listWinRef.windowId);
    await closeUnfocusedWindow(detailWinRef.windowId);
  }

  naverPlaceSearchRunning = false;
  await setNaverPlaceSearchStatus({ running: false, error: naverPlaceSearchStop ? "cancelled" : "", currentKeyword: "" });
  return { ok: true };
}

async function startPlacePhotoDownload(reviews) {
  if (placePhotoDownloadRunning) return { ok: false, reason: "already_running" };

  const jobs = [];
  (reviews || []).forEach((r, reviewIndex) => {
    const urls = Array.isArray(r.photoUrls) ? r.photoUrls : [];
    urls.forEach((url, photoIndex) => {
      jobs.push({ url, reviewIndex, photoIndex, nickname: r.nickname, placeName: r.placeName });
    });
  });
  if (jobs.length === 0) return { ok: false, reason: "no_photos" };

  placePhotoDownloadRunning = true;
  await setPlacePhotoDownloadStatus({ running: true, total: jobs.length, done: 0, failed: 0, error: "" });

  const folder = sanitizeForFilename(jobs[0].placeName) || "플레이스";
  let done = 0;
  let failed = 0;

  for (const job of jobs) {
    const extMatch = job.url.match(/\.(jpg|jpeg|png|webp|gif)(?:[?&]|$)/i);
    const ext = extMatch ? extMatch[1].toLowerCase() : "jpg";
    const filename = `네이버플레이스사진/${folder}/${String(job.reviewIndex + 1).padStart(3, "0")}_${
      sanitizeForFilename(job.nickname) || "익명"
    }_${job.photoIndex + 1}.${ext}`;

    try {
      await chrome.downloads.download({ url: job.url, filename, saveAs: false });
    } catch (err) {
      failed++;
    }
    done++;
    await setPlacePhotoDownloadStatus({ done, failed });
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  placePhotoDownloadRunning = false;
  await setPlacePhotoDownloadStatus({ running: false, done, failed });
  return { ok: true, total: jobs.length, failed };
}

// --- 네이버 플레이스 후기 기반 블로그 원고 생성 (AI) ---------------
// Takes review text the user pasted by hand, or pulled in from the
// place-review collector above, plus basic store info, and asks the
// Google Gemini API to
// (1) classify recurring keywords into 필수/좋은/시그니처메뉴 buckets and
// (2) draft a natural first-person blog post that works them in. Uses
// Gemini specifically because its free tier has no cost for this kind
// of occasional, low-volume use (unlike Anthropic/OpenAI, which are
// pay-per-call) — the tradeoff is the free tier's rate limits, which
// show up as an API error if hit. The user's own Gemini API key is
// stored locally and sent directly to generativelanguage.googleapis.com
// from this service worker — never to any server of ours. Only review
// body text is sent, never reviewer names/ids, so no individual
// reviewer's identity reaches the third-party API.

let blogDraftRunning = false;

async function getBlogDraftStatus() {
  const { blogDraftStatus } = await chrome.storage.local.get("blogDraftStatus");
  return (
    blogDraftStatus || {
      running: false,
      phase: "",
      error: "",
      result: null,
      updatedAt: 0,
    }
  );
}

async function setBlogDraftStatus(patch) {
  const current = await getBlogDraftStatus();
  const next = { ...current, ...patch, updatedAt: Date.now() };
  await chrome.storage.local.set({ blogDraftStatus: next });
  return next;
}

// Fetches a photo and base64-encodes it as Gemini's inline_data part
// format. Chunked String.fromCharCode rather than one huge call —
// a multi-MB image as a single fromCharCode.apply call can blow the
// function's argument-count limit.
async function fetchImageInlineData(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`이미지 요청 실패 (${res.status})`);
  const blob = await res.blob();
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunkSize));
  }
  return { mimeType: blob.type || "image/jpeg", data: btoa(binary) };
}

// --- 구글 리뷰(검색 결과 업체 패널) 수집 -------------------------
// collectGoogleReviews below is the original one-shot pass: extracts
// whatever review cards (extractVisibleGoogleReviews, in shared.js)
// are already rendered right now, no scrolling of its own. Kept as a
// manual fallback alongside startGoogleReviewCollection (further
// down), which drives loadMoreGoogleReviews (shared.js) to scroll the
// panel automatically — that function auto-detects the review panel's
// own scrollable ancestor at runtime rather than guessing Google's
// class name for it, since the panel looked like its own internally-
// scrolling column rather than scrolling the whole page. This is a
// first attempt at that detection, not yet confirmed against real
// usage the way the Naver collectors eventually were — if it stalls
// early or never finds more, that auto-detection is the first thing
// to revisit.
//
// Runs with allFrames: true since it isn't confirmed whether the
// review panel is same-frame with the search page or an embedded
// cross-origin frame; each frame's result is collected and the one
// with the most reviews wins (empty/irrelevant frames are harmless) —
// same reasoning as the Naver Place collector's frame handling.
function googleReviewDedupeKey(review) {
  if (review.reviewId) return "id:" + review.reviewId;
  return [review.nickname, review.date, (review.body || "").slice(0, 40)].join("|");
}

async function appendGoogleReviews(newReviews) {
  const { googleReviews } = await chrome.storage.local.get("googleReviews");
  const list = Array.isArray(googleReviews) ? googleReviews : [];
  const seen = new Set(list.map(googleReviewDedupeKey));
  let added = 0;
  newReviews.forEach((r) => {
    const key = googleReviewDedupeKey(r);
    if (seen.has(key)) return;
    seen.add(key);
    list.push(r);
    added++;
  });
  await chrome.storage.local.set({ googleReviews: list });
  return added;
}

async function collectGoogleReviews(tabId) {
  let pageUrl = "";
  try {
    const tab = await chrome.tabs.get(tabId);
    pageUrl = tab.url || "";
  } catch (err) {
    // ignore; pageUrl stays blank
  }

  let results;
  try {
    results = await chrome.scripting.executeScript({
      target: { tabId, allFrames: true },
      func: extractVisibleGoogleReviews,
    });
  } catch (err) {
    return { ok: false, error: (err && err.message) || "리뷰 패널을 찾지 못했습니다." };
  }

  const frameArrays = (results || []).map((r) => (Array.isArray(r && r.result) ? r.result : [])).filter((arr) => arr.length > 0);
  if (frameArrays.length === 0) {
    return { ok: false, error: '리뷰 카드를 찾지 못했습니다 — "리뷰" 패널이 화면에 열려있는 상태인지 확인해주세요.' };
  }
  const pageReviews = frameArrays.reduce((best, arr) => (arr.length > best.length ? arr : best), frameArrays[0]);

  const tagged = pageReviews.map((r) => ({ ...r, pageUrl, capturedAt: formatDateTime(new Date()) }));
  const added = await appendGoogleReviews(tagged);
  const { googleReviews } = await chrome.storage.local.get("googleReviews");
  const total = Array.isArray(googleReviews) ? googleReviews.length : 0;

  return { ok: true, found: pageReviews.length, added, total };
}

const GOOGLE_REVIEW_TARGET = 500;

async function getGoogleReviewStatus() {
  const { googleReviewStatus } = await chrome.storage.local.get("googleReviewStatus");
  return googleReviewStatus || { running: false, phase: "", collected: 0, total: 0, error: "" };
}

async function setGoogleReviewStatus(patch) {
  const current = await getGoogleReviewStatus();
  await chrome.storage.local.set({ googleReviewStatus: { ...current, ...patch } });
}

// Same shared isRunning/cancelRequested flags as the Coupang batch,
// Naver store, and Naver Place collectors above (only one automated
// run at a time; "중지" sends STOP_BATCH, same as the others), and the
// same "retry several times before concluding the list really stopped
// growing" shape that fixed the Smart Store collector's premature
// stop earlier this session — a single stall here isn't trusted as
// "no more reviews" either.
async function startGoogleReviewCollection(tabId) {
  isRunning = true;
  cancelRequested = false;
  stopReason = "";

  let pageUrl = "";
  try {
    const tab = await chrome.tabs.get(tabId);
    pageUrl = tab.url || "";
  } catch (err) {
    // ignore; pageUrl stays blank
  }

  await setGoogleReviewStatus({ running: true, phase: "수집 중", collected: 0, total: 0, error: "", startedAt: Date.now() });

  let collected = 0;
  let pageCount = 0;
  const MAX_PAGES = 120;

  while (collected < GOOGLE_REVIEW_TARGET && pageCount < MAX_PAGES && !cancelRequested) {
    let pageReviews = [];
    try {
      const results = await chrome.scripting.executeScript({
        target: { tabId, allFrames: true },
        func: extractVisibleGoogleReviews,
      });
      const frameArrays = (results || []).map((r) => (Array.isArray(r && r.result) ? r.result : [])).filter((arr) => arr.length > 0);
      pageReviews = frameArrays.reduce((best, arr) => (arr.length > best.length ? arr : best), frameArrays[0] || []);
    } catch (err) {
      break;
    }

    const tagged = pageReviews.map((r) => ({ ...r, pageUrl, capturedAt: formatDateTime(new Date()) }));
    const added = await appendGoogleReviews(tagged);
    collected += added;

    const status = await getGoogleReviewStatus();
    await setGoogleReviewStatus({ collected, total: status.total + added });

    if (collected >= GOOGLE_REVIEW_TARGET || cancelRequested) break;

    let hasNext = false;
    let consecutiveNoGrowth = 0;
    const MAX_CONSECUTIVE_NO_GROWTH = 5;
    while (!hasNext && consecutiveNoGrowth < MAX_CONSECUTIVE_NO_GROWTH && !cancelRequested) {
      try {
        const nextResults = await chrome.scripting.executeScript({
          target: { tabId, allFrames: true },
          func: loadMoreGoogleReviews,
        });
        const frameResults = (nextResults || []).map((r) => r && r.result).filter(Boolean);
        hasNext = frameResults.some((r) => r.ok);
      } catch (err) {
        hasNext = false;
      }
      if (hasNext) break;
      consecutiveNoGrowth++;
      if (consecutiveNoGrowth < MAX_CONSECUTIVE_NO_GROWTH) {
        await setGoogleReviewStatus({ phase: `더 불러오는 중 — 재시도 ${consecutiveNoGrowth}/${MAX_CONSECUTIVE_NO_GROWTH - 1}` });
        await delay(4000);
      }
    }
    await setGoogleReviewStatus({ phase: "수집 중" });
    if (!hasNext) break;

    pageCount++;
    await delayWithJitter(2500);
  }

  isRunning = false;
  await setGoogleReviewStatus({ running: false, error: cancelRequested ? "cancelled" : "" });
}

// Mirrors startPlacePhotoDownload above (same reason: a sequential
// download loop has to live in the service worker, not popup.js, since
// the popup's script is torn down the moment it loses focus).
let googlePhotoDownloadRunning = false;

async function getGooglePhotoDownloadStatus() {
  const { googlePhotoDownloadStatus } = await chrome.storage.local.get("googlePhotoDownloadStatus");
  return googlePhotoDownloadStatus || { running: false, total: 0, done: 0, failed: 0, error: "" };
}

async function setGooglePhotoDownloadStatus(patch) {
  const current = await getGooglePhotoDownloadStatus();
  await chrome.storage.local.set({ googlePhotoDownloadStatus: { ...current, ...patch } });
}

async function startGooglePhotoDownload(reviews) {
  if (googlePhotoDownloadRunning) return { ok: false, reason: "already_running" };

  const jobs = [];
  (reviews || []).forEach((r, reviewIndex) => {
    const urls = Array.isArray(r.photoUrls) ? r.photoUrls : [];
    urls.forEach((url, photoIndex) => {
      jobs.push({ url, reviewIndex, photoIndex, nickname: r.nickname });
    });
  });
  if (jobs.length === 0) return { ok: false, reason: "no_photos" };

  googlePhotoDownloadRunning = true;
  await setGooglePhotoDownloadStatus({ running: true, total: jobs.length, done: 0, failed: 0, error: "" });

  let done = 0;
  let failed = 0;

  for (const job of jobs) {
    const filename = `구글리뷰사진/${String(job.reviewIndex + 1).padStart(3, "0")}_${sanitizeForFilename(job.nickname) || "익명"}_${
      job.photoIndex + 1
    }.jpg`;

    try {
      await chrome.downloads.download({ url: job.url, filename, saveAs: false });
    } catch (err) {
      failed++;
    }
    done++;
    await setGooglePhotoDownloadStatus({ done, failed });
    await new Promise((resolve) => setTimeout(resolve, 150));
  }

  googlePhotoDownloadRunning = false;
  await setGooglePhotoDownloadStatus({ running: false, done, failed });
  return { ok: true, total: jobs.length, failed };
}

// photoSlots (optional) is an ordered list the caller already picked
// from the collected reviews' real photoUrls. First version of this
// only told Gemini which review each slot came from (text only) and
// asked it to guess a caption from that — confirmed live that this
// produces captions that don't match what's actually in the photo
// (e.g. a soup photo captioned "숯불에 노릇하게 굽기"), since a review
// with several photos can mention several different dishes in its
// text with no way to know which photo shows which. This fetches each
// photo and sends the actual image bytes to Gemini as inline_data
// parts, interleaved with its slot number and review context, so
// captions are grounded in what the model actually sees rather than
// inferred from text alone.
async function buildBlogDraftParts({ storeName, storeArea, storeCategory, signatureMenuHint, customInstructions, reviews, photoSlots }) {
  const hasPhotos = Array.isArray(photoSlots) && photoSlots.length > 0;
  const reviewBlock = reviews.map((r, i) => `${i + 1}. ${r}`).join("\n");

  const parts = [
    {
      text: `당신은 실제 방문 경험을 바탕으로 자연스러운 블로그 후기를 쓰는 한국어 블로거입니다. 아래는 "${storeName}"(${storeArea}, ${storeCategory}) 네이버 플레이스에 달린 실제 영수증리뷰 ${reviews.length}건입니다. 이 리뷰들에 공통적으로 나타나는 표현과 평가만 근거로 사용하세요 — 리뷰에 없는 내용을 지어내지 마세요.

[리뷰 목록]
${reviewBlock}
${signatureMenuHint ? `\n[참고: 알려준 시그니처 메뉴] ${signatureMenuHint}\n` : ""}${
        customInstructions ? `\n[작성자(사용자)의 추가 요청사항 — 반드시 반영할 것] ${customInstructions}\n` : ""
      }`,
    },
  ];

  if (hasPhotos) {
    parts.push({
      text: `\n아래에 사진 ${photoSlots.length}장이 번호 순서(1~${photoSlots.length})대로 첨부되어 있습니다. 각 사진 앞의 텍스트는 그 사진이 달린 리뷰의 평점/본문 일부로, 참고용일 뿐입니다 — 설명 문구는 반드시 그 사진에 실제로 보이는 내용(음식 종류, 플레이팅, 분위기 등)을 바탕으로 작성하세요.\n`,
    });
    for (let i = 0; i < photoSlots.length; i++) {
      const slot = photoSlots[i];
      parts.push({
        text: `사진 ${i + 1} (별점 ${slot.rating || "-"}, 리뷰: ${(slot.body || "").slice(0, 60) || "본문 없음"}):`,
      });
      try {
        parts.push({ inlineData: await fetchImageInlineData(slot.url) });
      } catch (err) {
        parts.push({ text: "(이 사진은 불러오지 못했습니다 — 리뷰 내용만 참고해 무난하게 작성)" });
      }
    }
  }

  parts.push({
    text: `
다음 작업을 수행하고, 다른 설명 없이 아래 JSON 형식으로만 답하세요(마크다운 코드블록 없이 순수 JSON 하나만):

{
  "requiredKeywords": ["지역+업종 조합 등 블로그 제목/본문에 꼭 들어가야 하는 키워드 2~4개"],
  "goodKeywords": ["리뷰에서 반복적으로 나타나는 긍정 표현(분위기, 가성비, 친절, 웨이팅 등) 3~6개"],
  "signatureMenu": ["리뷰에 자주 언급된 구체적 메뉴/음식 이름 1~5개"],
  "titles": ["사람들이 네이버에서 실제로 많이 검색할 법한 키워드(지역+업종, 지역+대표메뉴 등 requiredKeywords 조합 위주)를 앞쪽에 자연스럽게 넣은 블로그 제목 후보 3개. 각 25~40자 내외, 서로 다른 조합/느낌으로, 클릭하고 싶게 쓰되 낚시성 과장은 금지"],
  "hashtags": ["requiredKeywords/goodKeywords/signatureMenu와 지역명을 바탕으로 한 해시태그 10~15개, 전부 '#단어' 형태(태그 하나 안에는 띄어쓰기 없이 붙여쓰기, 예: '#신사역맛집'), 중복 없이"],
  "draft": "실제 1인칭 방문 후기 톤의 블로그 본문 전체 텍스트.${
    hasPhotos
      ? ` 사진이 많으니 1500~2500자 내외로, 문단을 충분히 나누고 각 문단 사이에 [사진 삽입: N] 마커를 한 줄로 넣어 총 ${photoSlots.length}개(1부터 ${photoSlots.length}까지 모두, 중복·누락 없이)를 사진 순서(위 첨부 순서)와 맞춰 배치.`
      : " 800~1200자 내외."
  } 과장 광고 문구 없이 자연스럽게 위 키워드들을 녹여서 작성. 리뷰에 단점/주의사항(예: 웨이팅, 협소한 주차)이 보이면 1개 정도 솔직하게 포함."${
      hasPhotos
        ? `,\n  "photoCaptions": ["사진 1부터 ${photoSlots.length}까지 순서대로, 각 사진에 실제로 보이는 내용을 바탕으로 한 짧은 설명 문구(5~15자 내외) ${photoSlots.length}개"]`
        : ""
    }
}`,
  });

  return parts;
}

// 503 ("model is currently experiencing high demand... usually
// temporary") is Google's own server being briefly overloaded, not
// anything wrong with the request — confirmed live, and worth a couple
// of automatic retries with backoff, especially now that a batch of
// 20+ drafts/posts means 20+ separate calls where any single one can
// hit this transient state. 429 (rate limit) deliberately isn't
// retried here: it means this request itself is the one over the
// free-tier quota, and retrying quickly within the same run is more
// likely to just trip it again than to help.
const GEMINI_RETRYABLE_STATUSES = new Set([503]);
const GEMINI_RETRY_DELAYS_MS = [2000, 5000];

// A 429 is this request itself tripping a quota, so the earlier
// "잠시 후 다시 시도" wording was misleading two different cases:
// a per-minute rate limit (worth a short wait) and a per-DAY quota
// (Google's own message gives a multi-hour retry delay, e.g.
// "Please retry in 3h38m49.305274s"). We parse the raw Google error
// text into a clear, Korean, case-specific message instead of
// dumping the raw English detail into the UI as-is.
const QUOTA_EXCEEDED_MARKER = "[일일 한도 초과]";

function describeGeminiRetryDelay(durationText) {
  const m = /^(?:(\d+)h)?(?:(\d+)m)?(?:([\d.]+)s)?$/.exec(durationText || "");
  if (!m || (!m[1] && !m[2] && !m[3])) return "";
  let hours = parseInt(m[1] || "0", 10);
  let minutes = parseInt(m[2] || "0", 10);
  const seconds = parseFloat(m[3] || "0");
  if (seconds >= 30) minutes += 1;
  if (minutes >= 60) {
    hours += 1;
    minutes -= 60;
  }
  const bits = [];
  if (hours > 0) bits.push(`${hours}시간`);
  if (minutes > 0 || hours === 0) bits.push(`${minutes}분`);
  return bits.join(" ");
}

function formatGeminiApiError(status, detail) {
  if (status !== 429) {
    return `API 오류 (${status})${detail ? ": " + detail : ""}`;
  }

  const isDailyQuota = /per day/i.test(detail || "");
  const retryMatch = /retry in\s+([\dhms.]+)/i.exec(detail || "");
  const waitText = retryMatch ? describeGeminiRetryDelay(retryMatch[1]) : "";
  const limitMatch = /limit:\s*(\d+)/i.exec(detail || "");
  const modelMatch = /model:\s*([\w.-]+)/i.exec(detail || "");

  if (isDailyQuota) {
    const who = modelMatch ? `모델 "${modelMatch[1]}"의` : "이 모델의";
    const limitText = limitMatch ? ` (하루 ${limitMatch[1]}회)` : "";
    const waitSuffix = waitText
      ? ` 약 ${waitText} 후 다시 시도할 수 있습니다.`
      : " 보통 자정(태평양 시간 기준) 무렵 초기화됩니다.";
    return (
      `${QUOTA_EXCEEDED_MARKER} API 오류 (429): ${who} 무료 티어 일일 호출 한도${limitText}를 모두 사용했습니다.` +
      `${waitSuffix} 원고 개수를 줄이거나 여러 날에 나눠서 생성해보세요(원고/글 1개당 API 호출 1회입니다).`
    );
  }

  return `API 오류 (429): 호출이 너무 몰려 분당 한도를 초과했습니다.${
    waitText ? ` 약 ${waitText} 후 다시 시도하세요.` : " 잠시 후 다시 시도하세요."
  }`;
}

function isGeminiQuotaExceededMessage(message) {
  return typeof message === "string" && message.indexOf(QUOTA_EXCEEDED_MARKER) === 0;
}

async function callGeminiForBlogDraft({ apiKey, model, parts }) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
    model
  )}:generateContent?key=${encodeURIComponent(apiKey)}`;

  let lastError = null;
  for (let attempt = 0; attempt <= GEMINI_RETRY_DELAYS_MS.length; attempt++) {
    const res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        contents: [{ parts }],
      }),
    });

    if (!res.ok) {
      let detail = "";
      try {
        const errJson = await res.json();
        detail = (errJson && errJson.error && errJson.error.message) || "";
      } catch (err) {
        // response body wasn't JSON — leave detail blank
      }
      lastError = new Error(formatGeminiApiError(res.status, detail));

      if (GEMINI_RETRYABLE_STATUSES.has(res.status) && attempt < GEMINI_RETRY_DELAYS_MS.length) {
        await new Promise((resolve) => setTimeout(resolve, GEMINI_RETRY_DELAYS_MS[attempt]));
        continue;
      }
      throw lastError;
    }

    const data = await res.json();
    const candidate = data && data.candidates && data.candidates[0];
    const text =
      candidate && candidate.content && candidate.content.parts && candidate.content.parts[0] && candidate.content.parts[0].text;
    if (!text) {
      const blockReason = data && data.promptFeedback && data.promptFeedback.blockReason;
      throw new Error(blockReason ? `Gemini가 응답을 차단했습니다 (${blockReason})` : "API 응답에서 텍스트를 찾지 못했습니다.");
    }
    return text;
  }

  throw lastError;
}

// The model is asked for pure JSON but may still wrap it in a markdown
// fence or add stray whitespace — strip that defensively before
// parsing. If parsing still fails, falls back to showing the raw text
// as the draft (with empty keyword lists) rather than losing the
// response entirely.
function parseBlogDraftResponse(text, photoSlots) {
  const cleaned = text
    .trim()
    .replace(/^```(json)?/i, "")
    .replace(/```$/, "")
    .trim();
  let parsed;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    return {
      requiredKeywords: [],
      goodKeywords: [],
      signatureMenu: [],
      titles: [],
      hashtags: [],
      draft: text,
      photoCaptions: [],
      parseFailed: true,
    };
  }
  const hasPhotos = Array.isArray(photoSlots) && photoSlots.length > 0;
  let photoCaptions = Array.isArray(parsed.photoCaptions) ? parsed.photoCaptions.map((c) => String(c)) : [];
  // Pad/trim so the caption list always matches the number of photo
  // slots the caller asked for, even if the model under/over-counted —
  // the UI zips captions to slots by index and a length mismatch would
  // otherwise silently misattribute a caption to the wrong photo.
  if (hasPhotos) {
    while (photoCaptions.length < photoSlots.length) photoCaptions.push("");
    photoCaptions = photoCaptions.slice(0, photoSlots.length);
  }
  // The model is told to format each tag as "#단어" with no internal
  // spaces, but defensively normalize anyway: ensure a leading "#" and
  // strip any whitespace the model left inside one, rather than
  // trusting it followed the instruction exactly.
  const hashtags = Array.isArray(parsed.hashtags)
    ? parsed.hashtags
        .map((h) => "#" + String(h).replace(/\s+/g, "").replace(/^#+/, ""))
        .filter((h) => h.length > 1)
    : [];

  return {
    requiredKeywords: Array.isArray(parsed.requiredKeywords) ? parsed.requiredKeywords : [],
    goodKeywords: Array.isArray(parsed.goodKeywords) ? parsed.goodKeywords : [],
    signatureMenu: Array.isArray(parsed.signatureMenu) ? parsed.signatureMenu : [],
    titles: Array.isArray(parsed.titles) ? parsed.titles.map((t) => String(t)) : [],
    hashtags,
    draft: typeof parsed.draft === "string" ? parsed.draft : text,
    photoCaptions,
    parseFailed: false,
  };
}

async function generateBlogDraft({
  storeName,
  storeArea,
  storeCategory,
  signatureMenuHint,
  customInstructions,
  reviews,
  apiKey,
  model,
  photoSlots,
}) {
  if (blogDraftRunning) return { ok: false, reason: "already_running" };
  if (!apiKey) return { ok: false, reason: "no_api_key" };
  if (!Array.isArray(reviews) || reviews.length === 0) return { ok: false, reason: "no_reviews" };

  blogDraftRunning = true;
  await setBlogDraftStatus({
    running: true,
    phase: Array.isArray(photoSlots) && photoSlots.length > 0 ? "사진 불러오는 중" : "AI 분석 중",
    error: "",
    result: null,
  });

  try {
    const parts = await buildBlogDraftParts({
      storeName,
      storeArea,
      storeCategory,
      signatureMenuHint,
      customInstructions,
      reviews,
      photoSlots,
    });
    await setBlogDraftStatus({ phase: "AI 분석 중" });
    const text = await callGeminiForBlogDraft({ apiKey, model: model || "gemini-3.8-flash", parts });
    const result = parseBlogDraftResponse(text, photoSlots);
    result.photoSlots = Array.isArray(photoSlots) ? photoSlots : [];
    await setBlogDraftStatus({ running: false, phase: "완료", error: "", result });
    return { ok: true, result };
  } catch (err) {
    const rawMessage = (err && err.message) || "알 수 없는 오류";
    const quotaExceeded = isGeminiQuotaExceededMessage(rawMessage);
    const message = quotaExceeded ? rawMessage.slice(QUOTA_EXCEEDED_MARKER.length).trim() : rawMessage;
    await setBlogDraftStatus({ running: false, phase: "", error: message });
    return { ok: false, reason: "error", error: message, quotaExceeded };
  } finally {
    blogDraftRunning = false;
  }
}

// --- 쓰레드(Threads) 홍보글 생성 (AI) ----------------------------
// Short-form sibling of the blog-draft generator above: one small,
// fixed-size batch of photos + whichever reviews they came from -> one
// punchy Threads-length post. Reuses callGeminiForBlogDraft (it just
// takes a prebuilt `parts` array, nothing blog-specific about it) but
// has its own prompt/schema and its own running flag + status, since a
// Threads batch fires many more, smaller calls in one run than a
// single blog draft does and shouldn't be blocked by — or block — an
// unrelated blog-draft generation happening around the same time.
let threadsPostRunning = false;

async function getThreadsPostStatus() {
  const { threadsPostStatus } = await chrome.storage.local.get("threadsPostStatus");
  return threadsPostStatus || { running: false, phase: "", error: "", result: null, updatedAt: 0 };
}

async function setThreadsPostStatus(patch) {
  const current = await getThreadsPostStatus();
  const next = { ...current, ...patch, updatedAt: Date.now() };
  await chrome.storage.local.set({ threadsPostStatus: next });
  return next;
}

async function buildThreadsPostParts({ storeName, storeArea, storeCategory, customInstructions, reviewTexts, photoSlots }) {
  const reviewBlock = reviewTexts.map((r, i) => `${i + 1}. ${r}`).join("\n");

  const parts = [
    {
      text: `당신은 쓰레드(Threads)에서 반응이 좋은 글을 많이 써본 한국어 인플루언서입니다. 지금은 "${storeName}"(${storeArea}, ${storeCategory})을 실제로 다녀온 사람인 척 짧은 홍보 게시글 하나를 씁니다. 아래 [참고 리뷰]는 실제 손님들이 남긴 리뷰이고, 이 글에는 사진 ${photoSlots.length}장도 함께 올라갑니다. 리뷰에 없는 사실(가격, 영업시간, 메뉴 구성 등)은 지어내지 마세요.${
        customInstructions ? `\n\n[작성자(사용자)의 추가 요청사항 — 반드시 반영할 것] ${customInstructions}` : ""
      }

[쓰레드 글쓰기 스타일 — 블로그 원고처럼 쓰지 말 것]
쓰레드는 블로그가 아닙니다. 잘되는 쓰레드 글의 공통점은:
- 첫 줄이 "오늘은 ~에 다녀왔습니다" 같은 블로그식 도입이 아니라, 바로 훅으로 시작합니다. 감탄사, 단정적인 한 줄 평가, 공감 포인트, 혹은 짧은 질문으로 시작하세요. (예: "이집 진짜 미쳤다", "여기 왜 이제 알았지", "솔직히 기대 안 했는데")
- 완결된 격식체 문단 하나로 쓰지 말고, 짧은 문장/구 단위로 끊어서 줄바꿈을 자주 넣으세요. 한 줄에 한두 호흡 정도, 전체적으로 스캔하듯 읽히게.
- 말투는 "~습니다/~였습니다" 같은 격식체 블로그 문체가 아니라, "~임/~함/~인듯/~더라/진짜/완전/찐" 같은 가볍고 친근한 구어체 위주로. 가끔 "ㅋㅋ"나 "...", "!" 같은 구어적 리듬도 자연스럽게.
- "강추합니다", "꼭 방문해보세요", "분위기도 좋고 맛도 좋았어요" 같은 뻔한 광고 문구·상투어는 쓰지 마세요. 구체적인 디테일(사진에 실제로 보이는 것, 리뷰에 나온 구체적 표현)로 승부하세요.
- 메뉴 설명을 나열식으로 다 담으려 하지 말고, 가장 인상적인 포인트 1~2개에만 집중하세요 — 쓰레드는 정보 전달이 아니라 "느낌"을 전달하는 포맷입니다.
- 과한 이모지 도배 없이 1~2개만, 문장 끝이 아니라 자연스러운 자리에.

[참고 리뷰]
${reviewBlock}
`,
    },
  ];

  parts.push({
    text: `\n아래에 사진 ${photoSlots.length}장이 첨부되어 있습니다. 실제로 사진에 보이는 내용을 참고해서 글을 쓰세요(리뷰 텍스트만으로 추측하지 마세요).\n`,
  });
  for (let i = 0; i < photoSlots.length; i++) {
    const slot = photoSlots[i];
    parts.push({ text: `사진 ${i + 1}:` });
    try {
      parts.push({ inlineData: await fetchImageInlineData(slot.url) });
    } catch (err) {
      parts.push({ text: "(이 사진은 불러오지 못했습니다)" });
    }
  }

  parts.push({
    text: `
다른 설명 없이 아래 JSON 형식으로만 답하세요(마크다운 코드블록 없이 순수 JSON 하나만, text 값 안에는 실제 줄바꿈 대신 \\n을 사용):

{
  "text": "쓰레드에 바로 올릴 수 있는 본문. 위 스타일 가이드를 그대로 따를 것 — 훅으로 시작, 짧은 문장을 \\n으로 끊어서 3~6줄 정도, 구어체, 전체 300자 이내(사진이 글의 절반이니 텍스트는 짧게). 마지막 줄에 해시태그 2~4개(모두 '#단어' 형태, 띄어쓰기 없이, 쉼표 없이 공백으로 구분)."
}`,
  });

  return parts;
}

function parseThreadsPostResponse(text) {
  const cleaned = text
    .trim()
    .replace(/^```(json)?/i, "")
    .replace(/```$/, "")
    .trim();
  try {
    const parsed = JSON.parse(cleaned);
    if (typeof parsed.text === "string" && parsed.text.trim()) {
      return { text: parsed.text.trim(), parseFailed: false };
    }
  } catch (err) {
    // fall through to the raw-text fallback below
  }
  return { text: text.trim(), parseFailed: true };
}

async function generateThreadsPost({
  storeName,
  storeArea,
  storeCategory,
  customInstructions,
  reviewTexts,
  photoSlots,
  apiKey,
  model,
}) {
  if (threadsPostRunning) return { ok: false, reason: "already_running" };
  if (!apiKey) return { ok: false, reason: "no_api_key" };
  if (!Array.isArray(photoSlots) || photoSlots.length === 0) return { ok: false, reason: "no_photos" };

  threadsPostRunning = true;
  await setThreadsPostStatus({ running: true, phase: "AI 작성 중", error: "", result: null });

  try {
    const parts = await buildThreadsPostParts({ storeName, storeArea, storeCategory, customInstructions, reviewTexts, photoSlots });
    const text = await callGeminiForBlogDraft({ apiKey, model: model || "gemini-3.8-flash", parts });
    const result = parseThreadsPostResponse(text);
    await setThreadsPostStatus({ running: false, phase: "완료", error: "", result });
    return { ok: true, result };
  } catch (err) {
    const rawMessage = (err && err.message) || "알 수 없는 오류";
    const quotaExceeded = isGeminiQuotaExceededMessage(rawMessage);
    const message = quotaExceeded ? rawMessage.slice(QUOTA_EXCEEDED_MARKER.length).trim() : rawMessage;
    await setThreadsPostStatus({ running: false, phase: "", error: message });
    return { ok: false, reason: "error", error: message, quotaExceeded };
  } finally {
    threadsPostRunning = false;
  }
}

// --- 자동 반복 실행 (탭 열기 → 열려있는 탭 캡처+닫기를 주기적으로 반복) ----
// Chains the two existing, already-safe steps the user was doing by
// hand every time — "키워드로 상품 탭만 순서대로 열기" then "열려있는
// 쿠팡 상품 탭 모두 캡처" with auto-close on — into one repeating cycle,
// on a timer. Uses chrome.alarms rather than a plain setTimeout loop for
// the wait between cycles (same reasoning as the mail auto-send feature
// above): a bare in-memory delay can't survive Chrome killing an idle
// MV3 service worker, but an alarm does — Chrome wakes the worker
// specifically to fire it, so a multi-minute gap between cycles doesn't
// require this service worker to somehow stay alive the whole time.
const REPEAT_CYCLE_ALARM_NAME = "repeatCycleTick";

async function getRepeatCycleState() {
  const { repeatCycleState } = await chrome.storage.local.get("repeatCycleState");
  return (
    repeatCycleState || {
      running: false,
      keywords: [],
      perKeywordCount: 10,
      rocketOnly: false,
      source: "sellerDeals",
      productDelaySeconds: 10,
      cycleIntervalMinutes: 15,
      maxCycles: 20,
      cycleCount: 0,
      phase: "",
      error: "",
    }
  );
}

async function setRepeatCycleState(patch) {
  const current = await getRepeatCycleState();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ repeatCycleState: next });
  return next;
}

// One full cycle: open tabs for the configured keywords, wait for that
// to finish, then capture+close whatever Coupang product tabs are open
// (not just the ones this cycle opened — same as the manual button),
// then leave the alarm to fire the next cycle later. If a previous
// cycle is somehow still mid-flight when the alarm fires again (it ran
// long), this tick just no-ops rather than overlapping with it.
async function runOneRepeatCycle() {
  const state = await getRepeatCycleState();
  if (!state.running) return;
  if (isRunning) return;

  if (state.cycleCount >= state.maxCycles) {
    await chrome.alarms.clear(REPEAT_CYCLE_ALARM_NAME);
    repeatCycleRunning = false;
    await setRepeatCycleState({ running: false, phase: "" });
    return;
  }

  await setRepeatCycleState({ phase: "상품 탭 여는 중" });
  await startOpenProductTabs(
    state.keywords,
    state.perKeywordCount,
    state.rocketOnly,
    state.source,
    state.productDelaySeconds
  );

  if (stopReason === "blocked" || cancelRequested) {
    await chrome.alarms.clear(REPEAT_CYCLE_ALARM_NAME);
    repeatCycleRunning = false;
    await setRepeatCycleState({ running: false, phase: "", error: stopReason || "cancelled" });
    return;
  }

  await setRepeatCycleState({ phase: "열려있는 탭 캡처 중" });
  await captureOpenTabs(true);

  if (stopReason === "blocked" || cancelRequested) {
    await chrome.alarms.clear(REPEAT_CYCLE_ALARM_NAME);
    repeatCycleRunning = false;
    await setRepeatCycleState({ running: false, phase: "", error: stopReason || "cancelled" });
    return;
  }

  const latest = await getRepeatCycleState();
  await setRepeatCycleState({ cycleCount: latest.cycleCount + 1, phase: "다음 회차 대기 중" });
}

async function startRepeatCycle(
  keywords,
  perKeywordCount,
  rocketOnly,
  source,
  productDelaySeconds,
  cycleIntervalMinutes,
  maxCycles
) {
  const state = await getRepeatCycleState();
  if (state.running || isRunning || repeatCycleRunning) return { ok: false, reason: "already_running" };

  const intervalMinutes = Math.max(1, cycleIntervalMinutes || 15);

  repeatCycleRunning = true;
  await setRepeatCycleState({
    running: true,
    keywords,
    perKeywordCount,
    rocketOnly,
    source,
    productDelaySeconds,
    cycleIntervalMinutes: intervalMinutes,
    maxCycles: Math.max(1, maxCycles || 20),
    cycleCount: 0,
    phase: "",
    error: "",
    startedAt: Date.now(),
  });

  await chrome.alarms.create(REPEAT_CYCLE_ALARM_NAME, { periodInMinutes: intervalMinutes });
  runOneRepeatCycle(); // first cycle right away instead of waiting a full interval
  return { ok: true };
}

async function stopRepeatCycle() {
  await chrome.alarms.clear(REPEAT_CYCLE_ALARM_NAME);
  repeatCycleRunning = false;
  await setRepeatCycleState({ running: false, phase: "" });
}

// --- Paced Gmail auto-send (mail-composer.html) ----------------------
// chrome.alarms (unlike the in-memory isRunning/cancelRequested flags
// above) survives service worker restarts — Chrome wakes the worker to
// fire it — so this state lives entirely in chrome.storage.local
// rather than module-level variables.

const MAIL_AUTOSEND_ALARM_NAME = "mailAutosendTick";

async function getMailAutosendState() {
  const { mailAutosend } = await chrome.storage.local.get("mailAutosend");
  return (
    mailAutosend || {
      running: false,
      queue: [],
      countdownSeconds: 60,
      intervalMinutes: 30,
      processedCount: 0,
      dailyLimit: 0,
      dailySentDate: "",
      dailySentCount: 0,
    }
  );
}

function todayKey() {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

async function setMailAutosendState(patch) {
  const current = await getMailAutosendState();
  const next = { ...current, ...patch };
  await chrome.storage.local.set({ mailAutosend: next });
  return next;
}

function buildGmailComposeUrl(to, subject, body) {
  return (
    "https://mail.google.com/mail/?view=cm&fs=1" +
    `&to=${encodeURIComponent(to)}` +
    `&su=${encodeURIComponent(subject)}` +
    `&body=${encodeURIComponent(body)}`
  );
}

// Opens the next pending item's Gmail compose tab (in the foreground,
// so the user actually sees the countdown banner and can edit/cancel),
// injects the countdown+auto-send script, and marks the item handled.
// One call = at most one tab opened, matching the alarm's pacing.
async function processNextMailAutosendItem() {
  const state = await getMailAutosendState();
  if (!state.running) return;

  const idx = state.queue.findIndex((item) => item.status === "pending");
  if (idx === -1) {
    await chrome.alarms.clear(MAIL_AUTOSEND_ALARM_NAME);
    await setMailAutosendState({ running: false });
    return;
  }

  // Daily send cap (spam/account-suspension avoidance). The alarm keeps
  // firing on its usual hourly-pace cadence regardless of the cap — once
  // the calendar date rolls over, dailySentCount resets and sending just
  // resumes on the next tick, no extra "resume tomorrow" logic needed.
  const today = todayKey();
  const dailySentCount = state.dailySentDate === today ? state.dailySentCount || 0 : 0;
  if (state.dailySentDate !== today) {
    await setMailAutosendState({ dailySentDate: today, dailySentCount: 0 });
  }
  if (state.dailyLimit > 0 && dailySentCount >= state.dailyLimit) {
    return; // today's cap reached; try again on the next tick (which may be tomorrow)
  }

  const item = state.queue[idx];
  const url = buildGmailComposeUrl(item.to, item.subject, item.body);

  // Marked "opened" as soon as the tab exists — before script injection,
  // not after — so if the service worker gets killed mid-call, the next
  // alarm tick won't re-open a second compose tab (and risk a duplicate
  // send) for the same recipient. Worst case on that rare timing is a
  // compose tab with no countdown banner, which just needs a manual send.
  let tab;
  try {
    tab = await chrome.tabs.create({ url, active: true });
  } catch (err) {
    return; // couldn't even open the tab; leave item pending, retry next tick
  }

  const latest = await getMailAutosendState();
  const latestIdx = latest.queue.findIndex((q) => q.to === item.to && q.status === "pending");
  if (latestIdx !== -1) latest.queue[latestIdx].status = "opened";
  await setMailAutosendState({
    queue: latest.queue,
    processedCount: latest.processedCount + 1,
    dailySentDate: today,
    dailySentCount: dailySentCount + 1,
  });

  // Best-effort: mark the spreadsheet row red/bold so it's visible at a
  // glance which rows are already handled. Doesn't block/undo the
  // compose tab already opened above if the sheet is unreachable.
  if (state.sheetUrl && item.itemKey) {
    markSheetRowSent(state.sheetUrl, item.itemKey);
  }

  try {
    await waitForTabComplete(tab.id, TAB_LOAD_TIMEOUT_MS);
    await delay(1500); // let Gmail's SPA finish rendering the compose dialog
    await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: startGmailAutoSendCountdown,
      args: [state.countdownSeconds],
    });
  } catch (err) {
    // Banner injection failed — tab is open, user can still send manually.
  }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === MAIL_AUTOSEND_ALARM_NAME) processNextMailAutosendItem();
  if (alarm.name === REPEAT_CYCLE_ALARM_NAME) runOneRepeatCycle();
});

// Chrome clamps a periodic alarm to a 1-minute minimum, which caps the
// achievable rate at 60/hour — anything requested above that just runs
// at 1-minute intervals instead of erroring.
function computeIntervalMinutes(perHour) {
  const count = Math.min(Math.max(1, perHour || 2), 60);
  return Math.max(1, Math.round(60 / count));
}

async function startMailAutosend(queue, countdownSeconds, perHour, sheetUrl, dailyLimit) {
  const state = await getMailAutosendState();
  if (state.running) return { ok: false, reason: "already_running" };

  const intervalMinutes = computeIntervalMinutes(perHour);

  // dailySentDate/dailySentCount are deliberately left untouched here
  // (not reset to 0) — the daily cap tracks total sends across the whole
  // day, including ones from a previous start/stop of this same tool
  // earlier today, not just this one queue/batch.
  await setMailAutosendState({
    running: true,
    queue: queue.map((item) => ({ ...item, status: "pending" })),
    countdownSeconds: countdownSeconds || 60,
    intervalMinutes,
    processedCount: 0,
    startedAt: Date.now(),
    sheetUrl: sheetUrl || "",
    dailyLimit: dailyLimit || 0,
  });

  await chrome.alarms.create(MAIL_AUTOSEND_ALARM_NAME, { periodInMinutes: intervalMinutes });
  processNextMailAutosendItem(); // send the first one right away instead of waiting a full interval
  return { ok: true };
}

async function stopMailAutosend() {
  await chrome.alarms.clear(MAIL_AUTOSEND_ALARM_NAME);
  await setMailAutosendState({ running: false });
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.type === "START_BATCH" && message.sourceTabId) {
    if (isRunning || repeatCycleRunning) {
      sendResponse({ ok: false, reason: "already_running" });
      return false;
    }
    startBatch(message.sourceTabId, message.rocketOnly, message.productDelaySeconds);
    sendResponse({ ok: true });
    return false;
  }
  if (message && message.type === "START_KEYWORD_BATCH" && Array.isArray(message.keywords)) {
    if (isRunning || repeatCycleRunning) {
      sendResponse({ ok: false, reason: "already_running" });
      return false;
    }
    startKeywordBatch(message.keywords, message.perKeywordCount, message.rocketOnly, message.source, message.productDelaySeconds);
    sendResponse({ ok: true });
    return false;
  }
  if (message && message.type === "OPEN_KEYWORD_PRODUCT_TABS" && Array.isArray(message.keywords)) {
    if (isRunning || repeatCycleRunning) {
      sendResponse({ ok: false, reason: "already_running" });
      return false;
    }
    startOpenProductTabs(message.keywords, message.perKeywordCount, message.rocketOnly, message.source, message.productDelaySeconds);
    sendResponse({ ok: true });
    return false;
  }
  if (message && message.type === "CAPTURE_OPEN_TABS") {
    if (isRunning || repeatCycleRunning) {
      sendResponse({ ok: false, reason: "already_running" });
      return false;
    }
    captureOpenTabs(message.closeAfterCapture);
    sendResponse({ ok: true });
    return false;
  }
  if (message && message.type === "STOP_BATCH") {
    cancelRequested = true;
    stopReason = "cancelled";
    if (repeatCycleRunning) stopRepeatCycle(); // also stops any repeat cycle waiting between rounds
    sendResponse({ ok: true, wasRunning: isRunning || repeatCycleRunning });
    return false;
  }
  if (message && message.type === "PING") {
    sendResponse({ ok: true, isRunning });
    return false;
  }
  if (message && message.type === "START_REPEAT_CYCLE" && Array.isArray(message.keywords)) {
    startRepeatCycle(
      message.keywords,
      message.perKeywordCount,
      message.rocketOnly,
      message.source,
      message.productDelaySeconds,
      message.cycleIntervalMinutes,
      message.maxCycles
    ).then(sendResponse);
    return true; // async response
  }
  if (message && message.type === "GET_REPEAT_CYCLE_STATUS") {
    getRepeatCycleState().then(sendResponse);
    return true;
  }
  if (message && message.type === "START_NAVER_REVIEW_COLLECTION" && message.tabId) {
    if (isRunning || repeatCycleRunning) {
      sendResponse({ ok: false, reason: "already_running" });
      return false;
    }
    startNaverReviewCollection(message.tabId, !!message.photoOnly);
    sendResponse({ ok: true });
    return false;
  }
  if (message && message.type === "GET_NAVER_REVIEW_STATUS") {
    getNaverReviewStatus().then(sendResponse);
    return true;
  }
  if (message && message.type === "START_PLACE_REVIEW_COLLECTION" && message.tabId) {
    if (isRunning || repeatCycleRunning) {
      sendResponse({ ok: false, reason: "already_running" });
      return false;
    }
    startPlaceReviewCollection(message.tabId);
    sendResponse({ ok: true });
    return false;
  }
  if (message && message.type === "GET_PLACE_REVIEW_STATUS") {
    getPlaceReviewStatus().then(sendResponse);
    return true;
  }
  if (message && message.type === "COLLECT_GOOGLE_REVIEWS" && message.tabId) {
    collectGoogleReviews(message.tabId).then(sendResponse);
    return true;
  }
  if (message && message.type === "START_GOOGLE_REVIEW_COLLECTION" && message.tabId) {
    if (isRunning || repeatCycleRunning) {
      sendResponse({ ok: false, reason: "already_running" });
      return false;
    }
    startGoogleReviewCollection(message.tabId);
    sendResponse({ ok: true });
    return false;
  }
  if (message && message.type === "GET_GOOGLE_REVIEW_STATUS") {
    getGoogleReviewStatus().then(sendResponse);
    return true;
  }
  if (message && message.type === "START_GOOGLE_PHOTO_DOWNLOAD" && Array.isArray(message.reviews)) {
    startGooglePhotoDownload(message.reviews).then(sendResponse);
    return true;
  }
  if (message && message.type === "GET_GOOGLE_PHOTO_DOWNLOAD_STATUS") {
    getGooglePhotoDownloadStatus().then(sendResponse);
    return true;
  }
  if (message && message.type === "START_PLACE_PHOTO_DOWNLOAD" && Array.isArray(message.reviews)) {
    startPlacePhotoDownload(message.reviews).then(sendResponse);
    return true;
  }
  if (message && message.type === "GET_PLACE_PHOTO_DOWNLOAD_STATUS") {
    getPlacePhotoDownloadStatus().then(sendResponse);
    return true;
  }
  if (message && message.type === "START_IMAGE_COLLECT" && Array.isArray(message.categories)) {
    startImageCollect(message.tabId, message.siteLabel, message.categories).then(sendResponse);
    return true;
  }
  if (message && message.type === "GET_IMAGE_COLLECT_STATUS") {
    getImageCollectStatus().then(sendResponse);
    return true;
  }
  if (message && message.type === "START_SITE_CAPTURE" && Array.isArray(message.categories)) {
    startSiteCapture(message.siteLabel, message.categories).then(sendResponse);
    return true;
  }
  if (message && message.type === "GET_SITE_CAPTURE_STATUS") {
    getSiteCaptureStatus().then(sendResponse);
    return true;
  }
  if (message && message.type === "START_META_COLLECT" && Array.isArray(message.categories)) {
    startMetaCollect(message.tabId, message.siteLabel, message.categories).then(sendResponse);
    return true;
  }
  if (message && message.type === "GET_META_COLLECT_STATUS") {
    getMetaCollectStatus().then(sendResponse);
    return true;
  }
  if (message && message.type === "START_NAVER_PLACE_SEARCH" && Array.isArray(message.keywords)) {
    startNaverPlaceSearchCollection(message.keywords).then(sendResponse);
    return true;
  }
  if (message && message.type === "STOP_NAVER_PLACE_SEARCH") {
    naverPlaceSearchStop = true;
    sendResponse({ ok: true });
    return true;
  }
  if (message && message.type === "GET_NAVER_PLACE_SEARCH_STATUS") {
    getNaverPlaceSearchStatus().then(sendResponse);
    return true;
  }
  if (message && message.type === "START_MAIL_AUTOSEND" && Array.isArray(message.queue)) {
    startMailAutosend(message.queue, message.countdownSeconds, message.perHour, message.sheetUrl, message.dailyLimit).then(
      sendResponse
    );
    return true; // async response
  }
  if (message && message.type === "STOP_MAIL_AUTOSEND") {
    stopMailAutosend().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (message && message.type === "GET_MAIL_AUTOSEND_STATUS") {
    getMailAutosendState().then(sendResponse);
    return true;
  }
  if (message && message.type === "GENERATE_BLOG_DRAFT" && Array.isArray(message.reviews)) {
    generateBlogDraft(message).then(sendResponse);
    return true;
  }
  if (message && message.type === "GET_BLOG_DRAFT_STATUS") {
    getBlogDraftStatus().then(sendResponse);
    return true;
  }
  if (message && message.type === "GENERATE_THREADS_POST" && Array.isArray(message.photoSlots)) {
    generateThreadsPost(message).then(sendResponse);
    return true;
  }
  if (message && message.type === "GET_THREADS_POST_STATUS") {
    getThreadsPostStatus().then(sendResponse);
    return true;
  }
  return false;
});

function flashActionBadge(tabId, text, color) {
  chrome.action.setBadgeText({ text, tabId });
  chrome.action.setBadgeBackgroundColor({ color, tabId });
  setTimeout(() => chrome.action.setBadgeText({ text: "", tabId }), 1500);
}

// Keyboard-shortcut capture for genuine manual browsing: the user
// opens product pages themselves (clicking links/tabs like any normal
// shopper) and just presses the shortcut on each one instead of
// opening the popup and clicking the capture button. Every page load
// here is a real user navigation, not something this extension
// triggered, so it carries none of the request-pattern risk that the
// batch/keyword auto-capture modes do.
chrome.commands.onCommand.addListener(async (command) => {
  if (command !== "capture-current-page") return;

  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) return;

  try {
    const result = await extractFromTab(tab.id);

    if (result && result.success) {
      const { added } = await appendRecord({ ...result.data, keyword: "", capturedAt: formatDateTime(new Date()) });
      if (added) {
        flashActionBadge(tab.id, "OK", "#16a34a");
      } else {
        flashActionBadge(tab.id, "DUP", "#d97706");
      }
    } else {
      flashActionBadge(tab.id, "X", "#dc2626");
    }
  } catch (err) {
    flashActionBadge(tab.id, "X", "#dc2626");
  }
});

// Chrome can terminate an idle MV3 service worker and restart it later
// on the next event; any in-flight batch loop (and its in-memory
// isRunning/cancelRequested flags) is lost when that happens, which
// would otherwise leave batchStatus stuck at running:true forever with
// nothing left to respond to "중지". This runs once whenever the
// worker starts up and repairs that stale state.
(async () => {
  const status = await getBatchStatus();
  if (status.running && !isRunning) {
    await setBatchStatus({ running: false, error: "interrupted" });
  }
  const naverStatus = await getNaverReviewStatus();
  if (naverStatus.running && !isRunning) {
    await setNaverReviewStatus({ running: false, error: "interrupted" });
  }
  const placeStatus = await getPlaceReviewStatus();
  if (placeStatus.running && !isRunning) {
    await setPlaceReviewStatus({ running: false, error: "interrupted" });
  }
  const photoDownloadStatus = await getPlacePhotoDownloadStatus();
  if (photoDownloadStatus.running && !placePhotoDownloadRunning) {
    await setPlacePhotoDownloadStatus({ running: false, error: "interrupted" });
  }
  const googleStatus = await getGoogleReviewStatus();
  if (googleStatus.running && !isRunning) {
    await setGoogleReviewStatus({ running: false, error: "interrupted" });
  }
  const googlePhotoStatus = await getGooglePhotoDownloadStatus();
  if (googlePhotoStatus.running && !googlePhotoDownloadRunning) {
    await setGooglePhotoDownloadStatus({ running: false, error: "interrupted" });
  }
  const imageCollectStatus = await getImageCollectStatus();
  if (imageCollectStatus.running && !imageCollectRunning) {
    await setImageCollectStatus({ running: false, error: "interrupted" });
  }
  const siteCaptureStatus = await getSiteCaptureStatus();
  if (siteCaptureStatus.running && !siteCaptureRunning) {
    await setSiteCaptureStatus({ running: false, error: "interrupted" });
  }
  const metaCollectStatus = await getMetaCollectStatus();
  if (metaCollectStatus.running && !metaCollectRunning) {
    await setMetaCollectStatus({ running: false, error: "interrupted" });
  }
  const naverPlaceSearchStatus = await getNaverPlaceSearchStatus();
  if (naverPlaceSearchStatus.running && !naverPlaceSearchRunning) {
    await setNaverPlaceSearchStatus({ running: false, error: "interrupted" });
  }
  // Unlike the two above, an active repeat cycle isn't marked
  // "interrupted" here — its REPEAT_CYCLE_ALARM_NAME alarm survives this
  // restart just like it does, and will keep firing on schedule. Only
  // the in-memory repeatCycleRunning mirror needs restoring so the
  // "already_running" guards work correctly again; the next alarm tick
  // just starts a fresh cycle (any sub-step lost mid-flight isn't
  // resumed, but nothing is left stuck).
  const repeatCycle = await getRepeatCycleState();
  if (repeatCycle.running) repeatCycleRunning = true;

  const blogStatus = await getBlogDraftStatus();
  if (blogStatus.running && !blogDraftRunning) {
    await setBlogDraftStatus({ running: false, error: "interrupted" });
  }

  const threadsStatus = await getThreadsPostStatus();
  if (threadsStatus.running && !threadsPostRunning) {
    await setThreadsPostStatus({ running: false, error: "interrupted" });
  }
})();
