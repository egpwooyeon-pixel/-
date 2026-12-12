const CSV_COLUMNS = [
  { key: "capturedAt", header: "캡처일시" },
  { key: "keyword", header: "검색키워드" },
  { key: "sellerName", header: "상호/대표자" },
  { key: "address", header: "사업장 소재지" },
  { key: "email", header: "e-mail" },
  { key: "phone", header: "연락처" },
  { key: "mailOrderNo", header: "통신판매업 신고번호" },
  { key: "bizRegNo", header: "사업자번호" },
  { key: "safetyService", header: "구매안전서비스" },
  { key: "productTitle", header: "상품명(탭 제목)" },
  { key: "pageUrl", header: "상품 URL" },
];

// extractCoupangSellerInfo, clickShippingTabIfPresent and
// findProductLinksOnListingPage are defined in shared.js (loaded
// before this file in popup.html) so both the popup and the
// background service worker use the same extraction logic.

function setStatus(message, type) {
  const el = document.getElementById("status");
  el.textContent = message || "";
  el.className = type ? type : "";
}

function formatDateTime(d) {
  const pad = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

async function getRecords() {
  const { records } = await chrome.storage.local.get("records");
  return Array.isArray(records) ? records : [];
}

async function saveRecords(records) {
  await chrome.storage.local.set({ records });
}

function renderList(records) {
  document.getElementById("countNum").textContent = String(records.length);
  const listEl = document.getElementById("list");
  listEl.innerHTML = "";

  if (records.length === 0) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "아직 캡처된 항목이 없습니다.";
    listEl.appendChild(empty);
    return;
  }

  records
    .slice()
    .reverse()
    .forEach((rec) => {
      const originalIndex = records.indexOf(rec);
      const item = document.createElement("div");
      item.className = "item";

      const seller = document.createElement("div");
      seller.className = "seller";
      seller.textContent = rec.sellerName || "(상호 미확인)";
      item.appendChild(seller);

      const meta = document.createElement("div");
      meta.className = "meta";
      meta.textContent = `${rec.capturedAt || ""} · ${rec.productTitle || ""}`;
      item.appendChild(meta);

      const delBtn = document.createElement("button");
      delBtn.className = "del";
      delBtn.textContent = "삭제";
      delBtn.addEventListener("click", async () => {
        const current = await getRecords();
        current.splice(originalIndex, 1);
        await saveRecords(current);
        renderList(current);
      });
      item.appendChild(delBtn);

      listEl.appendChild(item);
    });
}

function csvEscape(value) {
  const s = String(value ?? "");
  if (/[",\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function buildCsv(records) {
  const header = CSV_COLUMNS.map((c) => csvEscape(c.header)).join(",");
  const rows = records.map((rec) =>
    CSV_COLUMNS.map((c) => csvEscape(rec[c.key])).join(",")
  );
  return [header, ...rows].join("\r\n");
}

function toBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  bytes.forEach((b) => {
    binary += String.fromCharCode(b);
  });
  return btoa(binary);
}

async function handleCapture() {
  setStatus("캡처 중...", "");
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) {
    setStatus("현재 탭을 확인할 수 없습니다.", "error");
    return;
  }
  if (!tab.url || !/coupang\.com/i.test(tab.url)) {
    setStatus("쿠팡 상품페이지가 아닌 것 같습니다. 그래도 시도합니다...", "");
  }

  let injectionResults;
  try {
    injectionResults = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: extractCoupangSellerInfo,
    });
  } catch (err) {
    setStatus("페이지에서 정보를 읽어올 수 없습니다. 쿠팡 상품페이지를 새로고침한 뒤 다시 시도해주세요.", "error");
    return;
  }

  const result = injectionResults && injectionResults[0] && injectionResults[0].result;
  if (!result || !result.success) {
    setStatus("'판매자 정보' 영역을 찾지 못했습니다. 상품페이지의 배송/교환/반품 안내 탭을 열어둔 상태인지 확인해주세요.", "error");
    return;
  }

  const record = {
    ...result.data,
    capturedAt: formatDateTime(new Date()),
  };

  const records = await getRecords();
  const key = extractCapturedItemKey(record.pageUrl);
  const alreadyCaptured = records.some((r) => extractCapturedItemKey(r.pageUrl) === key);
  if (alreadyCaptured) {
    setStatus(`이미 캡처된 상품입니다: ${record.sellerName || "상호 미확인"}`, "");
    return;
  }

  record.itemKey = key;
  record.sheetSynced = false;
  records.push(record);
  await saveRecords(records);
  renderList(records);
  setStatus(`캡처 완료: ${record.sellerName || "상호 미확인"}`, "ok");

  const syncResult = await postRecordsToSheet([record]).catch(() => ({ ok: false }));
  if (syncResult && syncResult.ok) {
    record.sheetSynced = true;
    const latest = await getRecords();
    const idx = latest.findIndex((r) => extractCapturedItemKey(r.pageUrl) === key);
    if (idx !== -1) latest[idx].sheetSynced = true;
    await saveRecords(latest);
    renderList(latest);
    setStatus(`캡처 완료 (구글시트 반영됨): ${record.sellerName || "상호 미확인"}`, "ok");
  }
}

async function handleDownload() {
  const records = await getRecords();
  if (records.length === 0) {
    setStatus("저장된 항목이 없습니다.", "error");
    return;
  }
  const csv = "﻿" + buildCsv(records);
  const base64 = toBase64Utf8(csv);
  const dateStr = formatDateTime(new Date()).replace(/[:\s]/g, "-");
  try {
    await chrome.downloads.download({
      url: `data:text/csv;charset=utf-8;base64,${base64}`,
      filename: `coupang_seller_info_${dateStr}.csv`,
      saveAs: true,
    });
    setStatus("CSV 다운로드를 시작했습니다.", "ok");
  } catch (err) {
    setStatus("다운로드에 실패했습니다.", "error");
  }
}

// --- 네이버 스토어 리뷰 수집 (베타) -----------------------------------

const NAVER_REVIEW_CSV_COLUMNS = [
  { key: "sortLabel", header: "정렬기준" },
  { key: "rating", header: "평점" },
  { key: "reviewerId", header: "작성자" },
  { key: "date", header: "작성일" },
  { key: "option", header: "구매옵션" },
  { key: "body", header: "리뷰내용" },
  { key: "photoCount", header: "첨부사진수" },
  { key: "photoUrlsJoined", header: "사진URL" },
  { key: "reviewId", header: "리뷰ID" },
  { key: "pageUrl", header: "상품 URL" },
  { key: "capturedAt", header: "캡처일시" },
];

function buildNaverReviewCsv(reviews) {
  const header = NAVER_REVIEW_CSV_COLUMNS.map((c) => csvEscape(c.header)).join(",");
  const rows = reviews.map((r) => {
    const row = { ...r, photoUrlsJoined: (Array.isArray(r.photoUrls) ? r.photoUrls : []).join(" | ") };
    return NAVER_REVIEW_CSV_COLUMNS.map((c) => csvEscape(row[c.key])).join(",");
  });
  return [header, ...rows].join("\r\n");
}

async function handleNaverReviewStart() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) {
    setStatus("현재 탭을 확인할 수 없습니다.", "error");
    return;
  }
  if (!tab.url || !/(brand|smartstore)\.naver\.com/i.test(tab.url)) {
    setStatus("네이버 스마트스토어/브랜드스토어 상품페이지에서 사용해주세요.", "error");
    return;
  }

  const photoOnly = document.getElementById("naverReviewPhotoOnlyCheckbox").checked;
  const ok = window.confirm(
    `현재 탭에서 리뷰를 "최신순" 500개, "평점 낮은순" 500개 순서대로 모읍니다.\n` +
      (photoOnly ? `먼저 "포토/동영상" 필터를 적용해서 사진 있는 리뷰만 모읍니다.\n` : "") +
      `페이지 사이 약 3초씩 쉬면서 진행하며, 리뷰 영역이 화면에 보이는 상태여야 정렬/다음 버튼을 찾을 수 있습니다.\n` +
      `아직 실제 사이트에서 충분히 검증되지 않은 베타 기능이라 일부 상품에서 동작하지 않을 수 있습니다.\n시작할까요?`
  );
  if (!ok) return;

  const response = await chrome.runtime.sendMessage({ type: "START_NAVER_REVIEW_COLLECTION", tabId: tab.id, photoOnly });
  if (response && response.ok === false) {
    setStatus("이미 다른 작업이 진행 중입니다.", "error");
    return;
  }
  setStatus("네이버 리뷰 수집을 시작했습니다.", "ok");
  renderNaverReviewStatus();
}

async function handleNaverReviewStop() {
  await chrome.runtime.sendMessage({ type: "STOP_BATCH" });
  setStatus("네이버 리뷰 수집을 중지했습니다.", "ok");
  renderNaverReviewStatus();
}

async function handleNaverReviewDownload() {
  const { naverReviews } = await chrome.storage.local.get("naverReviews");
  const reviews = Array.isArray(naverReviews) ? naverReviews : [];
  if (reviews.length === 0) {
    setStatus("수집된 리뷰가 없습니다.", "error");
    return;
  }
  const csv = "﻿" + buildNaverReviewCsv(reviews);
  const base64 = toBase64Utf8(csv);
  const dateStr = formatDateTime(new Date()).replace(/[:\s]/g, "-");
  try {
    await chrome.downloads.download({
      url: `data:text/csv;charset=utf-8;base64,${base64}`,
      filename: `naver_reviews_${dateStr}.csv`,
      saveAs: true,
    });
    setStatus("리뷰 CSV 다운로드를 시작했습니다.", "ok");
  } catch (err) {
    setStatus("다운로드에 실패했습니다.", "error");
  }
}

// Display-only — must match GOOGLE_REVIEW_TARGET in background.js
// (popup.js and background.js are separate script contexts, so this
// can't just reference that constant directly).
const GOOGLE_REVIEW_TARGET_HINT = 500;

const GOOGLE_REVIEW_CSV_COLUMNS = [
  { key: "rating", header: "별점" },
  { key: "nickname", header: "작성자" },
  { key: "reviewerMeta", header: "작성자정보" },
  { key: "date", header: "작성일(상대)" },
  { key: "body", header: "리뷰내용" },
  { key: "photoCount", header: "첨부사진수" },
  { key: "photoUrlsJoined", header: "사진URL" },
  { key: "reviewId", header: "리뷰ID" },
  { key: "profileUrl", header: "작성자프로필" },
  { key: "pageUrl", header: "검색페이지 URL" },
  { key: "capturedAt", header: "캡처일시" },
];

function buildGoogleReviewCsv(reviews) {
  const header = GOOGLE_REVIEW_CSV_COLUMNS.map((c) => csvEscape(c.header)).join(",");
  const rows = reviews.map((r) => {
    const row = { ...r, photoUrlsJoined: (Array.isArray(r.photoUrls) ? r.photoUrls : []).join(" | ") };
    return GOOGLE_REVIEW_CSV_COLUMNS.map((c) => csvEscape(row[c.key])).join(",");
  });
  return [header, ...rows].join("\r\n");
}

function isGoogleSearchTab(tab) {
  return !!(tab && tab.url && /^https:\/\/(www\.google\.|maps\.google\.)/i.test(tab.url));
}

async function handleGoogleReviewStart() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) {
    setStatus("현재 탭을 확인할 수 없습니다.", "error");
    return;
  }
  if (!isGoogleSearchTab(tab)) {
    setStatus("구글 검색(google.com) 결과 페이지에서 사용해주세요.", "error");
    return;
  }
  const response = await chrome.runtime.sendMessage({ type: "START_GOOGLE_REVIEW_COLLECTION", tabId: tab.id });
  if (!response || !response.ok) {
    setStatus(response && response.reason === "already_running" ? "이미 다른 수집 작업이 진행 중입니다." : "시작하지 못했습니다.", "error");
    return;
  }
  renderGoogleReviewStatus();
}

async function handleGoogleReviewStop() {
  await chrome.runtime.sendMessage({ type: "STOP_BATCH" });
  setStatus("구글 리뷰 수집을 중지했습니다.", "ok");
  renderGoogleReviewStatus();
}

// Manual fallback for when the auto-scroll (loadMoreGoogleReviews,
// shared.js) doesn't find/scroll the right container on some layout:
// unlike the loop above, this has no background status to poll — one
// click reads whatever's currently rendered and returns immediately.
async function handleGoogleReviewCollect() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) {
    setStatus("현재 탭을 확인할 수 없습니다.", "error");
    return;
  }
  if (!isGoogleSearchTab(tab)) {
    setStatus("구글 검색(google.com) 결과 페이지에서 사용해주세요.", "error");
    return;
  }
  const el = document.getElementById("googleReviewProgress");
  el.textContent = "수집 중...";
  const response = await chrome.runtime.sendMessage({ type: "COLLECT_GOOGLE_REVIEWS", tabId: tab.id });
  if (!response || !response.ok) {
    el.textContent = (response && response.error) || "수집에 실패했습니다.";
    return;
  }
  el.textContent = `이번에 ${response.found}건 발견, 새로 ${response.added}건 추가됨 (누적 ${response.total}건)`;
}

async function handleGoogleReviewClear() {
  await chrome.storage.local.set({ googleReviews: [] });
  document.getElementById("googleReviewProgress").textContent = "초기화했습니다.";
}

async function handleGoogleReviewPhotosDownload() {
  const { googleReviews } = await chrome.storage.local.get("googleReviews");
  const reviews = Array.isArray(googleReviews) ? googleReviews : [];
  const totalPhotos = reviews.reduce((sum, r) => sum + (Array.isArray(r.photoUrls) ? r.photoUrls.length : 0), 0);
  if (totalPhotos === 0) {
    setStatus("다운로드할 사진이 없습니다.", "error");
    return;
  }
  const ok = window.confirm(
    "수집되는 사진은 리뷰 작성자가 올린 것입니다. 참고용으로 내려받는 건 괜찮지만, 블로그·광고 등에 재사용하려면 저작권법상 원작성자의 허락이 필요할 수 있습니다. 계속할까요?"
  );
  if (!ok) return;
  const response = await chrome.runtime.sendMessage({ type: "START_GOOGLE_PHOTO_DOWNLOAD", reviews });
  if (!response || !response.ok) {
    setStatus(response && response.reason === "already_running" ? "이미 다운로드가 진행 중입니다." : "다운로드를 시작하지 못했습니다.", "error");
    return;
  }
  renderGooglePhotoDownloadStatus();
}

async function renderGoogleReviewStatus() {
  const status = await chrome.runtime.sendMessage({ type: "GET_GOOGLE_REVIEW_STATUS" });
  const el = document.getElementById("googleReviewProgress");
  const startBtn = document.getElementById("googleReviewStartBtn");
  if (!status || (!status.running && !status.total)) {
    el.textContent = "";
    if (startBtn) startBtn.disabled = !!(status && status.running);
    return;
  }
  if (startBtn) startBtn.disabled = !!status.running;
  if (status.running) {
    el.innerHTML = status.phase ? `수집 중 — ${status.phase}` : `수집 중 — <b>${status.collected}</b> / ${GOOGLE_REVIEW_TARGET_HINT}건`;
  } else if (status.error === "interrupted") {
    el.textContent = `크롬이 확장프로그램을 잠시 재시작해 중단됐습니다 (${status.collected}건까지 저장됨). 필요하면 다시 시작해주세요.`;
  } else if (status.error === "cancelled") {
    el.textContent = `중지됨: ${status.collected}건까지 수집됨`;
  } else if (status.error) {
    el.textContent = `${status.error} (${status.collected}건 수집됨)`;
  } else {
    el.textContent = `완료: ${status.collected}건 수집됨 — 자동 스크롤이 일찍 멈췄다면 "지금 보이는 리뷰만 수집"으로 더 모아보세요.`;
  }
}

async function renderGooglePhotoDownloadStatus() {
  const status = await chrome.runtime.sendMessage({ type: "GET_GOOGLE_PHOTO_DOWNLOAD_STATUS" });
  const el = document.getElementById("googlePhotoDownloadProgress");
  if (!el) return;
  if (!status || (!status.running && !status.total)) {
    el.textContent = "";
    return;
  }
  if (status.running) {
    el.innerHTML = `사진 다운로드 중 — <b>${status.done}</b> / ${status.total}장${
      status.failed ? ` (실패 ${status.failed}장)` : ""
    }`;
  } else if (status.error === "interrupted") {
    el.textContent = `크롬이 확장프로그램을 잠시 재시작해 중단됐습니다 (${status.done}/${status.total}장까지 받음). 필요하면 다시 시작해주세요.`;
  } else {
    el.textContent = `사진 다운로드 완료: ${status.done - status.failed}장 (실패 ${status.failed}장)`;
  }
}

async function handleGoogleReviewDownload() {
  const { googleReviews } = await chrome.storage.local.get("googleReviews");
  const reviews = Array.isArray(googleReviews) ? googleReviews : [];
  if (reviews.length === 0) {
    setStatus("수집된 구글 리뷰가 없습니다.", "error");
    return;
  }
  const csv = "﻿" + buildGoogleReviewCsv(reviews);
  const base64 = toBase64Utf8(csv);
  const dateStr = formatDateTime(new Date()).replace(/[:\s]/g, "-");
  try {
    await chrome.downloads.download({
      url: `data:text/csv;charset=utf-8;base64,${base64}`,
      filename: `google_reviews_${dateStr}.csv`,
      saveAs: true,
    });
    setStatus("리뷰 CSV 다운로드를 시작했습니다.", "ok");
  } catch (err) {
    setStatus("다운로드에 실패했습니다.", "error");
  }
}

async function renderNaverReviewStatus() {
  const status = await chrome.runtime.sendMessage({ type: "GET_NAVER_REVIEW_STATUS" });
  const el = document.getElementById("naverReviewProgress");
  const startBtn = document.getElementById("naverReviewStartBtn");
  if (!status || (!status.running && !status.total)) {
    el.textContent = "";
    startBtn.disabled = !!(status && status.running);
    return;
  }
  startBtn.disabled = !!status.running;
  if (status.running) {
    el.innerHTML = `"${status.phase}" 정렬 진행 중 — 이번 정렬 <b>${status.collected}</b> / ${status.target}건, 전체 누적 <b>${status.total}</b>건`;
  } else if (status.error === "interrupted") {
    el.textContent = `크롬이 확장프로그램을 잠시 재시작해 중단됐습니다 (누적 ${status.total}건까지 저장됨). 필요하면 다시 시작해주세요.`;
  } else if (status.error === "cancelled") {
    el.textContent = `중지됨: 누적 ${status.total}건까지 수집됨`;
  } else if (status.error === "blocked") {
    el.innerHTML = `<b class="blocked-warning">차단된 것으로 보여 멈췄습니다</b> (누적 ${status.total}건까지 저장됨).`;
  } else if (status.error) {
    el.textContent = `${status.error} (누적 ${status.total}건 수집됨)`;
  } else {
    el.textContent = `완료: 누적 ${status.total}건 수집됨`;
  }
}

// --- 네이버 플레이스(지도) 영수증리뷰 수집 (베타) -----------------

const PLACE_REVIEW_CSV_COLUMNS = [
  { key: "rating", header: "별점" },
  { key: "nickname", header: "작성자" },
  { key: "date", header: "방문일" },
  { key: "visitCount", header: "방문횟수" },
  { key: "authMethod", header: "인증수단" },
  { key: "visitInfo", header: "방문정보" },
  { key: "keywordTags", header: "키워드태그" },
  { key: "body", header: "리뷰내용" },
  { key: "photoCount", header: "첨부사진수" },
  { key: "photoUrlsJoined", header: "사진URL" },
  { key: "userId", header: "작성자ID" },
  { key: "pageUrl", header: "플레이스 URL" },
  { key: "capturedAt", header: "캡처일시" },
];

// --- 네이버 지도 검색결과 목록 수집 (베타) ---------------------------
const NAVER_PLACE_SEARCH_CSV_COLUMNS = [
  { key: "keyword", header: "검색키워드" },
  { key: "name", header: "상호명" },
  { key: "website", header: "홈페이지" },
  { key: "blog", header: "블로그" },
  { key: "instagram", header: "인스타그램 링크" },
  { key: "instagramHandle", header: "인스타그램 아이디" },
  { key: "facebook", header: "페이스북" },
  { key: "placeId", header: "플레이스ID" },
  { key: "url", header: "상세페이지 URL" },
];

function buildNaverPlaceSearchCsv(rows) {
  const header = NAVER_PLACE_SEARCH_CSV_COLUMNS.map((c) => csvEscape(c.header)).join(",");
  const body = rows.map((r) => NAVER_PLACE_SEARCH_CSV_COLUMNS.map((c) => csvEscape(r[c.key])).join(","));
  return [header, ...body].join("\r\n");
}

async function handleNaverPlaceSearchStart() {
  const raw = document.getElementById("naverPlaceSearchKeywords").value;
  const keywords = raw
    .split("\n")
    .map((k) => k.trim())
    .filter(Boolean);
  if (keywords.length === 0) {
    setStatus("검색 키워드를 1개 이상 입력하세요(한 줄에 하나씩).", "error");
    return;
  }

  const ok = window.confirm(
    `키워드 ${keywords.length}개를 하나씩 네이버 지도에서 검색해, 각 검색결과 목록을 끝까지 스크롤하며(키워드당 최대 300곳)\n` +
      `상호명·홈페이지·블로그·인스타그램·페이스북을 모읍니다. 작은 별도 창에서 처리되며, 지금 보고 있는 탭은 건드리지 않습니다(화면 구석에 작은 창이 잠깐씩 나타날 수 있어요 — 내용을 제대로 읽으려면 필요합니다).\n` +
      `SNS 링크는 네이버 플레이스에 적힌 것만 가져오고, 그 사이트들에 직접 들어가지는 않습니다.\n` +
      `업체·키워드 수가 많으면 꽤 오래 걸릴 수 있고, 아직 실제 화면에서 충분히 검증되지 않은 베타 기능입니다.\n시작할까요?`
  );
  if (!ok) return;

  const response = await chrome.runtime.sendMessage({ type: "START_NAVER_PLACE_SEARCH", keywords });
  if (response && response.ok === false) {
    if (response.reason === "already_running") setStatus("이미 목록 수집이 진행 중입니다.", "error");
    else if (response.reason === "no_keywords") setStatus("검색 키워드를 1개 이상 입력하세요.", "error");
    else setStatus("목록 수집을 시작하지 못했습니다.", "error");
    return;
  }
  setStatus("네이버 지도 검색결과 목록 수집을 시작했습니다 — 팝업을 닫아도 계속됩니다.", "ok");
  renderNaverPlaceSearchStatus();
}

async function handleNaverPlaceSearchStop() {
  await chrome.runtime.sendMessage({ type: "STOP_NAVER_PLACE_SEARCH" });
  setStatus("목록 수집을 중지했습니다.", "ok");
  renderNaverPlaceSearchStatus();
}

async function handleNaverPlaceSearchDownload() {
  const { naverPlaceSearchResults } = await chrome.storage.local.get("naverPlaceSearchResults");
  const rows = Array.isArray(naverPlaceSearchResults) ? naverPlaceSearchResults : [];
  if (rows.length === 0) {
    setStatus("수집된 업체가 없습니다.", "error");
    return;
  }
  const csv = "﻿" + buildNaverPlaceSearchCsv(rows);
  const base64 = toBase64Utf8(csv);
  const dateStr = formatDateTime(new Date()).replace(/[:\s]/g, "-");
  try {
    await chrome.downloads.download({
      url: `data:text/csv;charset=utf-8;base64,${base64}`,
      filename: `naver_place_search_${dateStr}.csv`,
      saveAs: true,
    });
    setStatus("CSV 다운로드를 시작했습니다.", "ok");
  } catch (err) {
    setStatus("다운로드에 실패했습니다.", "error");
  }
}

async function handleNaverPlaceSearchClear() {
  const ok = window.confirm("수집된 업체 목록을 전부 지울까요?");
  if (!ok) return;
  await chrome.storage.local.set({ naverPlaceSearchResults: [] });
  setStatus("수집된 업체 목록을 모두 지웠습니다.", "ok");
  renderNaverPlaceSearchStatus();
}

async function renderNaverPlaceSearchStatus() {
  const status = await chrome.runtime.sendMessage({ type: "GET_NAVER_PLACE_SEARCH_STATUS" });
  const el = document.getElementById("naverPlaceSearchProgress");
  if (!el) return;
  if (!status || (!status.running && !status.collected)) {
    el.textContent = "";
    return;
  }
  if (status.running) {
    el.innerHTML = `키워드 <b>${status.keywordDone}</b> / ${status.keywordTotal} 처리 중${
      status.currentKeyword ? ` ("${status.currentKeyword}")` : ""
    } — 총 <b>${status.collected}</b>곳 처리함`;
  } else if (status.error === "cancelled") {
    el.textContent = `중지됨 (키워드 ${status.keywordDone}/${status.keywordTotal}, 총 ${status.collected}곳까지 처리함)`;
  } else if (status.error === "interrupted") {
    el.textContent = `크롬이 확장프로그램을 잠시 재시작해 중단됐습니다 (총 ${status.collected}곳까지 처리함). 필요하면 다시 시작해주세요.`;
  } else {
    el.textContent = `목록 수집 완료: 키워드 ${status.keywordTotal}개, 총 ${status.collected}곳 처리함`;
  }
}

function buildPlaceReviewCsv(reviews) {
  const header = PLACE_REVIEW_CSV_COLUMNS.map((c) => csvEscape(c.header)).join(",");
  const rows = reviews.map((r) => {
    const row = { ...r, photoUrlsJoined: (Array.isArray(r.photoUrls) ? r.photoUrls : []).join(" | ") };
    return PLACE_REVIEW_CSV_COLUMNS.map((c) => csvEscape(row[c.key])).join(",");
  });
  return [header, ...rows].join("\r\n");
}

async function handlePlaceReviewStart() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) {
    setStatus("현재 탭을 확인할 수 없습니다.", "error");
    return;
  }
  if (!tab.url || !/(map|pcmap\.place|m\.place|place)\.naver\.com/i.test(tab.url)) {
    setStatus("네이버 지도(map.naver.com) 업체 페이지에서 사용해주세요.", "error");
    return;
  }

  const ok = window.confirm(
    `현재 탭에서 리뷰를 최대 150건, "펼쳐서 더보기" 버튼을 자동으로 클릭하며 모읍니다(약 2.5초 간격).\n` +
      `리뷰 탭이 화면에 보이는 상태여야 하며, 정렬 버튼은 건드리지 않고 지금 선택된 정렬 그대로 모읍니다.\n` +
      `막 검증을 시작한 베타 기능이라 일부 업체 페이지에서 동작하지 않을 수 있습니다.\n시작할까요?`
  );
  if (!ok) return;

  const response = await chrome.runtime.sendMessage({ type: "START_PLACE_REVIEW_COLLECTION", tabId: tab.id });
  if (response && response.ok === false) {
    setStatus("이미 다른 작업이 진행 중입니다.", "error");
    return;
  }
  setStatus("네이버 플레이스 리뷰 수집을 시작했습니다.", "ok");
  renderPlaceReviewStatus();
}

async function handlePlaceReviewStop() {
  await chrome.runtime.sendMessage({ type: "STOP_BATCH" });
  setStatus("네이버 플레이스 리뷰 수집을 중지했습니다.", "ok");
  renderPlaceReviewStatus();
}

async function handlePlaceReviewDownload() {
  const { placeReviews } = await chrome.storage.local.get("placeReviews");
  const reviews = Array.isArray(placeReviews) ? placeReviews : [];
  if (reviews.length === 0) {
    setStatus("수집된 리뷰가 없습니다.", "error");
    return;
  }
  const csv = "﻿" + buildPlaceReviewCsv(reviews);
  const base64 = toBase64Utf8(csv);
  const dateStr = formatDateTime(new Date()).replace(/[:\s]/g, "-");
  try {
    await chrome.downloads.download({
      url: `data:text/csv;charset=utf-8;base64,${base64}`,
      filename: `place_reviews_${dateStr}.csv`,
      saveAs: true,
    });
    setStatus("리뷰 CSV 다운로드를 시작했습니다.", "ok");
  } catch (err) {
    setStatus("다운로드에 실패했습니다.", "error");
  }
}

// The actual download loop runs in background.js, not here. A popup's
// own script is torn down the instant the popup loses focus (clicking
// elsewhere, the OS download notification popping up, etc.) — a long
// sequential loop living only in popup.js would stop dead after
// whatever download was in flight, which is exactly the "only the
// first photo downloaded" symptom this replaced. Every other
// multi-step job in this extension (batch capture, review collection,
// mail autosend) already runs in the background service worker for
// the same reason; this just brings photo downloads in line with that.
async function handlePlaceReviewPhotosDownload() {
  const { placeReviews } = await chrome.storage.local.get("placeReviews");
  const reviews = Array.isArray(placeReviews) ? placeReviews : [];
  const totalPhotos = reviews.reduce((sum, r) => sum + (Array.isArray(r.photoUrls) ? r.photoUrls.length : 0), 0);

  if (totalPhotos === 0) {
    setStatus("다운로드할 사진이 없습니다. 먼저 리뷰를 수집하세요.", "error");
    return;
  }

  const ok = window.confirm(
    `사진 ${totalPhotos}장을 다운로드합니다 (브라우저 다운로드 폴더 안 "네이버플레이스사진" 폴더에 저장됩니다).\n` +
      `※ 리뷰 작성자가 올린 사진입니다 — 블로그 등에 그대로 재사용하려면 저작권상 원작성자의 허락이 필요할 수 있습니다.\n` +
      `팝업을 닫아도 백그라운드에서 계속 진행됩니다.\n계속할까요?`
  );
  if (!ok) return;

  const response = await chrome.runtime.sendMessage({ type: "START_PLACE_PHOTO_DOWNLOAD", reviews });
  if (response && response.ok === false) {
    if (response.reason === "already_running") setStatus("이미 사진 다운로드가 진행 중입니다.", "error");
    else setStatus("다운로드할 사진이 없습니다.", "error");
    return;
  }
  setStatus(`사진 다운로드를 시작했습니다 (총 ${totalPhotos}장) — 팝업을 닫아도 계속됩니다.`, "ok");
  renderPlacePhotoDownloadStatus();
}

async function renderPlacePhotoDownloadStatus() {
  const status = await chrome.runtime.sendMessage({ type: "GET_PLACE_PHOTO_DOWNLOAD_STATUS" });
  const el = document.getElementById("placePhotoDownloadProgress");
  if (!el) return;
  if (!status || (!status.running && !status.total)) {
    el.textContent = "";
    return;
  }
  if (status.running) {
    el.innerHTML = `사진 다운로드 중 — <b>${status.done}</b> / ${status.total}장${
      status.failed ? ` (실패 ${status.failed}장)` : ""
    }`;
  } else if (status.error === "interrupted") {
    el.textContent = `크롬이 확장프로그램을 잠시 재시작해 중단됐습니다 (${status.done}/${status.total}장까지 받음). 필요하면 다시 시작해주세요.`;
  } else {
    el.textContent = `사진 다운로드 완료: ${status.done - status.failed}장 (실패 ${status.failed}장)`;
  }
}

// ---------- 사이트 이미지 모음 다운로드 ----------
// 열려 있는 탭(사용자가 보고 있는 실제 사이트)에서 메뉴(카테고리) 링크를 먼저 찾아 보여주고,
// 고른 카테고리만 background 가 순서대로 열어 이미지 주소를 모은 뒤 chrome.downloads 로
// "사이트이미지/<사이트명>/<카테고리명>/..." 폴더에 받습니다 — 사진 다운로드 기능과 같은 방식.
let imageCollectCandidates = [];
let imageCollectSite = { tabId: null, label: "" };

async function handleImageCollectFind() {
  setStatus("");
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id || !/^https?:/.test(tab.url || "")) {
    setStatus("먼저 이미지를 모을 사이트 탭을 열고, 그 탭에서 확장프로그램 아이콘을 눌러주세요.", "error");
    return;
  }

  let results = [];
  try {
    const injected = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: () => {
        const origin = location.origin;
        const seen = new Set();
        const out = [];
        const links = document.querySelectorAll(
          "nav a[href], header a[href], [class*='nav'] a[href], [class*='gnb'] a[href], [class*='menu'] a[href]"
        );
        links.forEach((a) => {
          try {
            const u = new URL(a.getAttribute("href"), location.href);
            if (u.origin !== origin) return;
            const key = u.href.split("#")[0];
            if (!key || seen.has(key)) return;
            const label = (a.textContent || "").trim().replace(/\s+/g, " ").slice(0, 30);
            if (!label) return;
            seen.add(key);
            out.push({ label, url: key });
          } catch (_) {
            // 상대/잘못된 href는 건너뜀
          }
        });
        return [{ label: "현재 페이지", url: location.href }, ...out].slice(0, 40);
      },
    });
    results = (injected && injected[0] && injected[0].result) || [];
  } catch (err) {
    setStatus("이 페이지에서는 카테고리를 찾을 수 없습니다 (브라우저 내부 페이지 등에서는 동작하지 않습니다).", "error");
    return;
  }

  imageCollectCandidates = Array.isArray(results) ? results : [];
  if (imageCollectCandidates.length === 0) {
    setStatus("메뉴(카테고리) 링크를 찾지 못했습니다.", "error");
    return;
  }
  imageCollectSite = { tabId: tab.id, label: tab.title || tab.url };
  renderImageCollectList();
}

function renderImageCollectList() {
  const box = document.getElementById("imageCollectList");
  box.innerHTML = "";
  imageCollectCandidates.forEach((item, i) => {
    const label = document.createElement("label");
    label.style.display = "block";
    const cb = document.createElement("input");
    cb.type = "checkbox";
    cb.checked = true;
    cb.dataset.idx = String(i);
    label.appendChild(cb);
    label.appendChild(document.createTextNode(" " + item.label));
    box.appendChild(label);
  });
  document.getElementById("imageCollectActions").style.display = "";
}

async function handleImageCollectStart() {
  const box = document.getElementById("imageCollectList");
  const checked = [...box.querySelectorAll("input[type=checkbox]:checked")].map(
    (cb) => imageCollectCandidates[Number(cb.dataset.idx)]
  );
  if (checked.length === 0) {
    setStatus("다운로드할 카테고리를 1개 이상 선택하세요.", "error");
    return;
  }

  const ok = window.confirm(
    `선택한 ${checked.length}개 카테고리의 이미지를 다운로드합니다 (다운로드 폴더 안 "사이트이미지" 폴더 밑에 카테고리별로 나뉘어 저장됩니다).\n` +
      `※ 사이트에 있는 이미지입니다 — 다른 용도로 재사용하려면 저작권상 사이트 소유자의 허락이 필요할 수 있습니다.\n` +
      `원본 탭을 닫지 말고 그대로 열어두세요. 팝업은 닫아도 백그라운드에서 계속 진행됩니다.\n계속할까요?`
  );
  if (!ok) return;

  const response = await chrome.runtime.sendMessage({
    type: "START_IMAGE_COLLECT",
    tabId: imageCollectSite.tabId,
    siteLabel: imageCollectSite.label,
    categories: checked,
  });
  if (response && response.ok === false) {
    if (response.reason === "already_running") setStatus("이미 이미지 다운로드가 진행 중입니다.", "error");
    else setStatus("다운로드를 시작하지 못했습니다. 원본 탭이 닫혀 있지 않은지 확인해주세요.", "error");
    return;
  }
  setStatus("이미지 다운로드를 시작했습니다 — 팝업을 닫아도 계속됩니다.", "ok");
  renderImageCollectStatus();
}

async function renderImageCollectStatus() {
  const status = await chrome.runtime.sendMessage({ type: "GET_IMAGE_COLLECT_STATUS" });
  const el = document.getElementById("imageCollectProgress");
  if (!el) return;
  if (!status || (!status.running && !status.total && !status.done)) {
    el.textContent = "";
    return;
  }
  if (status.running) {
    el.innerHTML = `카테고리 ${status.catDone} / ${status.catTotal} 처리 중 — 이미지 <b>${status.done}</b>장 받음${
      status.failed ? ` (실패 ${status.failed}장)` : ""
    }${status.currentCategory ? ` · 지금: ${status.currentCategory}` : ""}`;
  } else if (status.error === "interrupted") {
    el.textContent = `크롬이 확장프로그램을 잠시 재시작해 중단됐습니다 (이미지 ${status.done}장까지 받음). 필요하면 다시 시작해주세요.`;
  } else {
    el.textContent = `이미지 다운로드 완료: ${status.done - status.failed}장 (실패 ${status.failed}장, 카테고리 ${status.catTotal}개)`;
  }
}

async function handleSiteCaptureStart() {
  const box = document.getElementById("imageCollectList");
  const checked = [...box.querySelectorAll("input[type=checkbox]:checked")].map(
    (cb) => imageCollectCandidates[Number(cb.dataset.idx)]
  );
  if (checked.length === 0) {
    setStatus("캡처할 카테고리를 1개 이상 선택하세요.", "error");
    return;
  }

  const ok = window.confirm(
    `선택한 ${checked.length}개 카테고리의 화면 전체를 캡처합니다 (다운로드 폴더 안 "모든카테고리 전체캡처" 폴더 밑에 카테고리별로 저장됩니다).\n` +
      `캡처하는 동안 별도 탭이 새로 열렸다 닫히고, 화면 위에 "확장프로그램이 디버깅 중" 알림이 잠깐 뜰 수 있는데 정상입니다.\n` +
      `원본 탭을 닫지 말고 그대로 열어두세요. 팝업은 닫아도 백그라운드에서 계속 진행됩니다.\n계속할까요?`
  );
  if (!ok) return;

  const response = await chrome.runtime.sendMessage({
    type: "START_SITE_CAPTURE",
    siteLabel: imageCollectSite.label,
    categories: checked,
  });
  if (response && response.ok === false) {
    if (response.reason === "already_running") setStatus("이미 전체화면 캡처가 진행 중입니다.", "error");
    else setStatus("캡처를 시작하지 못했습니다.", "error");
    return;
  }
  setStatus("전체화면 캡처를 시작했습니다 — 팝업을 닫아도 계속됩니다.", "ok");
  renderSiteCaptureStatus();
}

async function renderSiteCaptureStatus() {
  const status = await chrome.runtime.sendMessage({ type: "GET_SITE_CAPTURE_STATUS" });
  const el = document.getElementById("siteCaptureProgress");
  if (!el) return;
  if (!status || (!status.running && !status.catTotal)) {
    el.textContent = "";
    return;
  }
  if (status.running) {
    el.textContent = `전체화면 캡처 중 — 카테고리 ${status.catDone} / ${status.catTotal}${
      status.failed ? ` (실패 ${status.failed}개)` : ""
    }${status.currentCategory ? ` · 지금: ${status.currentCategory}` : ""}${
      status.failed && status.lastError ? ` · 마지막 오류: ${status.lastError}` : ""
    }`;
  } else if (status.error === "interrupted") {
    el.textContent = `크롬이 확장프로그램을 잠시 재시작해 중단됐습니다 (카테고리 ${status.catDone}/${status.catTotal}까지 캡처함). 필요하면 다시 시작해주세요.`;
  } else {
    el.textContent = `전체화면 캡처 완료: ${status.catDone - status.failed}개 (실패 ${status.failed}개, 카테고리 ${status.catTotal}개)${
      status.failed && status.lastError ? ` · 마지막 오류: ${status.lastError}` : ""
    }`;
  }
}

async function handleMetaCollectStart() {
  const box = document.getElementById("imageCollectList");
  const checked = [...box.querySelectorAll("input[type=checkbox]:checked")].map(
    (cb) => imageCollectCandidates[Number(cb.dataset.idx)]
  );
  if (checked.length === 0) {
    setStatus("메타정보를 가져올 카테고리를 1개 이상 선택하세요.", "error");
    return;
  }

  const response = await chrome.runtime.sendMessage({
    type: "START_META_COLLECT",
    tabId: imageCollectSite.tabId,
    siteLabel: imageCollectSite.label,
    categories: checked,
  });
  if (response && response.ok === false) {
    if (response.reason === "already_running") setStatus("이미 메타정보 가져오기가 진행 중입니다.", "error");
    else setStatus("메타정보 가져오기를 시작하지 못했습니다. 원본 탭이 닫혀 있지 않은지 확인해주세요.", "error");
    return;
  }
  setStatus("메타정보를 가져오는 중입니다 — 팝업을 닫아도 계속됩니다.", "ok");
  renderMetaCollectStatus();
}

async function renderMetaCollectStatus() {
  const status = await chrome.runtime.sendMessage({ type: "GET_META_COLLECT_STATUS" });
  const el = document.getElementById("metaCollectProgress");
  if (!el) return;
  if (!status || (!status.running && !status.catTotal)) {
    el.textContent = "";
    return;
  }
  if (status.running) {
    el.innerHTML = `메타정보 가져오는 중 — 카테고리 <b>${status.catDone}</b> / ${status.catTotal}${
      status.failed ? ` (실패 ${status.failed}개)` : ""
    }${status.currentCategory ? ` · 지금: ${status.currentCategory}` : ""}`;
  } else if (status.error === "interrupted") {
    el.textContent = `크롬이 확장프로그램을 잠시 재시작해 중단됐습니다 (카테고리 ${status.catDone}/${status.catTotal}까지 처리함). 필요하면 다시 시작해주세요.`;
  } else {
    el.textContent = `메타정보 가져오기 완료: ${status.catDone - status.failed}개 (실패 ${status.failed}개, 카테고리 ${status.catTotal}개)`;
  }
}

async function renderPlaceReviewStatus() {
  const status = await chrome.runtime.sendMessage({ type: "GET_PLACE_REVIEW_STATUS" });
  const el = document.getElementById("placeReviewProgress");
  const startBtn = document.getElementById("placeReviewStartBtn");
  if (!status || (!status.running && !status.collected)) {
    el.textContent = "";
    startBtn.disabled = !!(status && status.running);
    return;
  }
  startBtn.disabled = !!status.running;
  if (status.running) {
    el.innerHTML = status.phase ? `수집 중 — ${status.phase}` : `수집 중 — <b>${status.collected}</b> / ${status.target}건`;
  } else if (status.error === "interrupted") {
    el.textContent = `크롬이 확장프로그램을 잠시 재시작해 중단됐습니다 (${status.collected}건까지 저장됨). 필요하면 다시 시작해주세요.`;
  } else if (status.error === "cancelled") {
    el.textContent = `중지됨: ${status.collected}건까지 수집됨`;
  } else if (status.error) {
    el.textContent = `${status.error} (${status.collected}건 수집됨)`;
  } else {
    el.textContent = `완료: ${status.collected}건 수집됨`;
  }
}

// extractCapturedItemKey (from shared.js) identifies a seller offer
// by vendorItemId/itemId/productId, ignoring per-visit tracking
// params, so this catches duplicates even if they were captured
// before that key existed (e.g. records saved by an older version of
// this extension, before appendRecord started deduping on its own).
async function handleDedupeExisting() {
  const records = await getRecords();
  const seen = new Set();
  const deduped = [];
  for (const rec of records) {
    const key = extractCapturedItemKey(rec.pageUrl);
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(rec);
  }

  const removed = records.length - deduped.length;
  if (removed === 0) {
    setStatus("중복 항목이 없습니다.", "ok");
    return;
  }

  const ok = window.confirm(`중복 ${removed}건을 제거하고 ${deduped.length}건만 남깁니다. 계속할까요?`);
  if (!ok) return;

  await saveRecords(deduped);
  renderList(deduped);
  setStatus(`중복 ${removed}건을 제거했습니다.`, "ok");
}

async function handleClear() {
  const records = await getRecords();
  if (records.length === 0) return;
  const ok = window.confirm(`저장된 ${records.length}건을 모두 삭제할까요?`);
  if (!ok) return;
  await saveRecords([]);
  renderList([]);
  setStatus("전체 삭제했습니다.", "ok");
}

async function renderSheetSyncStatus() {
  const el = document.getElementById("sheetSyncStatus");
  const url = await getSheetWebAppUrl();
  if (!url) {
    el.textContent = "아직 구글시트가 연동되지 않았습니다.";
    return;
  }
  const records = await getRecords();
  const unsynced = records.filter((r) => !r.sheetSynced).length;
  el.textContent = unsynced > 0 ? `동기화 대기 중: ${unsynced}건` : "모두 동기화됨";
}

async function handleSaveSheetUrl() {
  const input = document.getElementById("sheetUrlInput");
  const url = input.value.trim();
  if (url && !/^https:\/\/script\.google(usercontent)?\.com\//.test(url)) {
    setStatus("Apps Script 웹앱 URL 형식이 맞는지 확인해주세요 (script.google.com으로 시작).", "error");
    return;
  }
  await chrome.storage.local.set({ sheetWebAppUrl: url });
  setStatus(url ? "구글시트 URL을 저장했습니다." : "구글시트 연동을 해제했습니다.", "ok");
  await renderSheetSyncStatus();
}

async function handleSyncNow() {
  const url = await getSheetWebAppUrl();
  if (!url) {
    setStatus("먼저 구글시트 웹앱 URL을 저장해주세요.", "error");
    return;
  }
  const records = await getRecords();
  const unsynced = records.filter((r) => !r.sheetSynced);
  if (unsynced.length === 0) {
    setStatus("동기화할 항목이 없습니다.", "ok");
    return;
  }

  setStatus(`구글시트로 ${unsynced.length}건 동기화 중...`, "");
  const result = await postRecordsToSheet(unsynced);

  if (result.ok) {
    const syncedKeys = new Set(unsynced.map((r) => extractCapturedItemKey(r.pageUrl)));
    const latest = await getRecords();
    latest.forEach((r) => {
      if (syncedKeys.has(extractCapturedItemKey(r.pageUrl))) r.sheetSynced = true;
    });
    await saveRecords(latest);
    renderList(latest);
    const dupText = result.duplicates > 0 ? ` (시트에 이미 있던 중복 ${result.duplicates}건은 건너뜀)` : "";
    setStatus(`동기화 완료: ${result.added}건${dupText}`, "ok");
  } else if (result.reason === "response_not_ok") {
    setStatus(`동기화 중 일부만 반영됐습니다 (${result.added}건). URL/배포 설정을 확인해주세요.`, "error");
  } else {
    setStatus("동기화에 실패했습니다. 네트워크 또는 URL을 확인해주세요.", "error");
  }
  await renderSheetSyncStatus();
}

function renderBatchStatus(status) {
  const progressEl = document.getElementById("batchProgress");
  const barWrap = document.getElementById("progressBar");
  const barFill = document.getElementById("progressBarFill");
  const startBtn = document.getElementById("batchStartBtn");
  const keywordStartBtn = document.getElementById("keywordStartBtn");
  const keywordOpenTabsBtn = document.getElementById("keywordOpenTabsBtn");
  const openTabsBtn = document.getElementById("captureOpenTabsBtn");

  const hasContent = status && (status.running || status.total > 0 || status.keywordTotal > 0);
  if (!hasContent) {
    progressEl.textContent = "";
    barWrap.classList.remove("active");
    startBtn.disabled = false;
    keywordStartBtn.disabled = false;
    keywordOpenTabsBtn.disabled = false;
    openTabsBtn.disabled = false;
    return;
  }

  const isKeywordMode = status.mode === "keywords" || status.mode === "open-tabs-keywords";
  const isOpenTabsOnly = status.mode === "open-tabs-keywords";
  const pct = status.total > 0 ? Math.round((status.done / status.total) * 100) : 0;
  barWrap.classList.add("active");
  barFill.style.width = `${pct}%`;
  startBtn.disabled = !!status.running;
  keywordStartBtn.disabled = !!status.running;
  keywordOpenTabsBtn.disabled = !!status.running;
  openTabsBtn.disabled = !!status.running;

  const titleSuffix = status.currentTitle ? " (" + status.currentTitle.slice(0, 22) + ")" : "";

  if (status.running && isOpenTabsOnly) {
    progressEl.innerHTML = `키워드 <b>${status.keywordDone} / ${status.keywordTotal}</b> "${status.currentKeyword}" · 탭 <b>${status.done} / ${status.total}</b>개 여는 중...`;
  } else if (status.running && isKeywordMode) {
    progressEl.innerHTML = `키워드 <b>${status.keywordDone} / ${status.keywordTotal}</b> "${status.currentKeyword}" · 상품 <b>${status.done} / ${status.total}</b> 캡처 중...${titleSuffix}`;
  } else if (status.running) {
    progressEl.innerHTML = `<b>${status.done} / ${status.total}</b> 캡처 중...${titleSuffix}`;
  } else if (status.error === "no_links_found") {
    progressEl.textContent = "이 페이지에서 상품 링크를 찾지 못했습니다. 쿠팡 검색/카테고리 목록 페이지에서 사용해주세요.";
  } else if (status.error === "listing_read_failed") {
    progressEl.textContent = "목록 페이지를 읽는 데 실패했습니다. 페이지를 새로고침한 뒤 다시 시도해주세요.";
  } else if (status.error === "no_keywords") {
    progressEl.textContent = "입력된 키워드가 없습니다.";
  } else if (status.error === "no_open_tabs") {
    progressEl.textContent = "열려있는 쿠팡 상품 탭을 찾지 못했습니다. 상품페이지를 몇 개 열어두고 다시 시도해주세요.";
  } else if (status.error === "interrupted") {
    const doneText = isKeywordMode ? `키워드 ${status.keywordDone} / ${status.keywordTotal}` : `${status.done} / ${status.total}건`;
    progressEl.innerHTML = `크롬이 확장프로그램을 잠시 재시작해 작업이 중단됐습니다 (<b>${doneText}</b>까지 저장됨). 필요하면 다시 시작해주세요.`;
  } else if (status.error === "cancelled") {
    const doneText = isKeywordMode ? `키워드 ${status.keywordDone} / ${status.keywordTotal}` : `${status.done} / ${status.total}건`;
    progressEl.innerHTML = `중지됨: <b>${doneText}</b>까지 처리`;
  } else if (status.error === "blocked") {
    const doneText = isKeywordMode ? `키워드 ${status.keywordDone} / ${status.keywordTotal}` : `${status.done} / ${status.total}건`;
    progressEl.innerHTML = `<b class="blocked-warning">쿠팡이 자동 접근을 차단한 것으로 보여 작업을 즉시 멈췄습니다</b> (${doneText}까지 저장됨). 몇 시간 정도 쉬었다가 훨씬 적은 개수로 다시 시도해주세요.`;
  } else if (isOpenTabsOnly && status.keywordTotal > 0) {
    progressEl.innerHTML = `완료: 키워드 <b>${status.keywordDone}</b> / ${status.keywordTotal}개 · 탭 열기 종료. "열려있는 쿠팡 상품 탭 모두 캡처"로 이어서 수집하세요.`;
  } else if (isKeywordMode && status.keywordTotal > 0) {
    const dupText = status.duplicates > 0 ? `, 중복 제외 ${status.duplicates}건` : "";
    progressEl.innerHTML = `완료: 키워드 <b>${status.keywordDone}</b> / ${status.keywordTotal}개 처리${dupText}`;
  } else if (status.total > 0) {
    const failedText = status.failed > 0 ? `, 실패 ${status.failed}건` : "";
    const dupText = status.duplicates > 0 ? `, 중복 제외 ${status.duplicates}건` : "";
    progressEl.innerHTML = `완료: <b>${status.done}</b> / ${status.total}건 처리${dupText}${failedText}`;
  }
}

async function handleCaptureOpenTabs() {
  const tabs = await chrome.tabs.query({ url: "*://www.coupang.com/*" });
  const productTabs = tabs.filter((t) => t.url && /\/vp\/products\/\d+/.test(t.url));

  if (productTabs.length === 0) {
    setStatus("열려있는 쿠팡 상품 탭을 찾지 못했습니다. 상품페이지를 몇 개 열어두고 다시 시도해주세요.", "error");
    return;
  }

  const closeAfterCapture = document.getElementById("closeTabsAfterCaptureCheckbox").checked;
  const closeNote = closeAfterCapture ? "\n캡처에 성공한 탭은 자동으로 닫힙니다 (실패한 탭은 확인할 수 있게 남겨둡니다)." : "";
  const ok = window.confirm(
    `현재 열려있는 쿠팡 상품 탭 ${productTabs.length}개에서 판매자정보를 읽어옵니다.\n새로 페이지를 열거나 요청을 보내지 않고, 이미 열려있는 탭만 읽습니다.${closeNote}\n시작할까요?`
  );
  if (!ok) return;

  const response = await chrome.runtime.sendMessage({ type: "CAPTURE_OPEN_TABS", closeAfterCapture });
  if (response && response.ok === false) {
    setStatus("이미 다른 캡처 작업이 진행 중입니다.", "error");
    return;
  }
  setStatus("열려있는 탭 캡처를 시작했습니다.", "ok");
}

// Read as seconds in the UI (easier for a non-technical user to reason
// about than milliseconds) and converted to ms here for the message to
// background.js, which applies it as the base delay between opening
// each product tab (plus its usual randomized jitter on top).
function getProductDelaySeconds() {
  const raw = parseInt(document.getElementById("productDelaySeconds").value, 10);
  if (!Number.isFinite(raw) || raw < 3) return 10;
  return Math.min(raw, 120);
}

async function handleBatchStart() {
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tab || !tab.id) {
    setStatus("현재 탭을 확인할 수 없습니다.", "error");
    return;
  }
  if (!tab.url || !/coupang\.com/i.test(tab.url)) {
    setStatus("쿠팡 검색/카테고리 목록 페이지에서 사용해주세요.", "error");
    return;
  }

  const rocketOnly = document.getElementById("rocketOnlyCheckbox").checked;

  let previewLinks = [];
  try {
    if (rocketOnly) {
      const clicked = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: clickRocketFilterIfPresent,
      });
      if (clicked && clicked[0] && clicked[0].result) {
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }

    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: findProductLinksOnListingPage,
      args: [rocketOnly],
    });
    previewLinks = (results && results[0] && results[0].result) || [];
  } catch (err) {
    setStatus("페이지를 읽는 데 실패했습니다. 새로고침 후 다시 시도해주세요.", "error");
    return;
  }

  if (previewLinks.length === 0) {
    setStatus(
      rocketOnly ? "이 페이지에서 로켓 배지 상품을 찾지 못했습니다." : "이 페이지에서 상품 링크를 찾지 못했습니다.",
      "error"
    );
    return;
  }

  const count = Math.min(previewLinks.length, 30);
  const rocketNote = rocketOnly ? " (로켓 배지 상품만)" : "";
  const productDelaySeconds = getProductDelaySeconds();
  const estimatedMinutes = Math.max(1, Math.round((count * productDelaySeconds) / 60));
  const ok = window.confirm(
    `상품 ${count}개${rocketNote}를 순서대로 열어 판매자정보를 자동 캡처합니다.\n한 번에 한 페이지씩만 열고, 상품 사이 약 ${productDelaySeconds}초씩 쉬면서 진행합니다(예상 약 ${estimatedMinutes}분). 팝업을 닫아도 계속됩니다.\n쿠팡이 접근을 차단하면 자동으로 즉시 멈춥니다.\n시작할까요?`
  );
  if (!ok) return;

  const response = await chrome.runtime.sendMessage({
    type: "START_BATCH",
    sourceTabId: tab.id,
    rocketOnly,
    productDelaySeconds,
  });
  if (response && response.ok === false) {
    setStatus("이미 자동 캡처가 진행 중입니다.", "error");
    return;
  }
  setStatus("자동 캡처를 시작했습니다.", "ok");
}

// Shared by handleKeywordStart and handleKeywordOpenTabs — both read
// the same keyword textarea/count/source/rocket/pace controls, they
// just send a different message type to background.js afterward.
// Returns null (after setting a status message) when input is invalid.
function readKeywordFormSettings() {
  const textarea = document.getElementById("keywordsInput");
  const countInput = document.getElementById("perKeywordCount");

  const allKeywords = textarea.value
    .split("\n")
    .map((k) => k.trim())
    .filter((k) => k.length > 0);

  if (allKeywords.length === 0) {
    setStatus("키워드를 한 줄에 하나씩 입력해주세요.", "error");
    return null;
  }

  const MAX_KEYWORDS = 50;
  const keywords = allKeywords.slice(0, MAX_KEYWORDS);
  const truncatedNote = allKeywords.length > MAX_KEYWORDS ? `\n(입력하신 ${allKeywords.length}개 중 앞 ${MAX_KEYWORDS}개만 사용합니다.)` : "";

  let perKeywordCount = parseInt(countInput.value, 10);
  if (!Number.isFinite(perKeywordCount) || perKeywordCount < 1) perKeywordCount = 1;
  if (perKeywordCount > 30) perKeywordCount = 30;
  countInput.value = String(perKeywordCount);

  const rocketOnly = document.getElementById("rocketOnlyCheckbox").checked;
  const source = document.getElementById("sourceSellerDeals").checked ? "sellerDeals" : "search";
  const productDelaySeconds = getProductDelaySeconds();
  const sourceNote = source === "sellerDeals" ? "판매자특가(np/omp) 페이지 안의 검색창에" : "쿠팡 검색(np/search)으로";
  const sellerDealsWarning =
    source === "sellerDeals"
      ? "\n판매자특가 페이지는 검색창을 코드로 직접 조작하는 방식이라, 화면 구성이 바뀌면 일부 키워드에서 검색이 안 될 수 있습니다 (그런 키워드는 건너뜁니다)."
      : "";

  return { keywords, perKeywordCount, rocketOnly, source, productDelaySeconds, sourceNote, sellerDealsWarning, truncatedNote };
}

async function handleKeywordStart() {
  const settings = readKeywordFormSettings();
  if (!settings) return;
  const { keywords, perKeywordCount, rocketOnly, source, productDelaySeconds, sourceNote, sellerDealsWarning, truncatedNote } = settings;

  const maxTotal = keywords.length * perKeywordCount;
  const estimatedMinutes = Math.max(1, Math.round((keywords.length * (11 + perKeywordCount * productDelaySeconds)) / 60));
  const rocketNote = rocketOnly ? " (로켓 배지 상품만)" : "";

  const ok = window.confirm(
    `${sourceNote} 키워드 ${keywords.length}개 × 키워드당 최대 ${perKeywordCount}개${rocketNote} = 최대 ${maxTotal}건을 수집합니다.\n한 번에 한 페이지씩만 열고, 상품 사이 약 ${productDelaySeconds}초씩 쉬면서 진행합니다(예상 약 ${estimatedMinutes}분). 팝업을 닫아도 계속됩니다.\n쿠팡이 접근을 차단하면 자동으로 즉시 멈춥니다.${sellerDealsWarning}${truncatedNote}\n시작할까요?`
  );
  if (!ok) return;

  const response = await chrome.runtime.sendMessage({
    type: "START_KEYWORD_BATCH",
    keywords,
    perKeywordCount,
    rocketOnly,
    source,
    productDelaySeconds,
  });
  if (response && response.ok === false) {
    setStatus("이미 자동 캡처가 진행 중입니다.", "error");
    return;
  }
  setStatus("키워드 자동 수집을 시작했습니다.", "ok");
}

// Just opens each product as its own new tab, one at a time, at the
// user-set pace — no auto-clicking, no auto-extraction, no auto-closing.
// The idea (per user request): opening tabs is the part that risks
// looking bot-like, so keep that slow and minimal, then let the existing
// "열려있는 쿠팡 상품 탭 모두 캡처" button (which only reads tabs
// already open — no new requests) do the actual capture afterward.
async function handleKeywordOpenTabs() {
  const settings = readKeywordFormSettings();
  if (!settings) return;
  const { keywords, perKeywordCount, rocketOnly, source, productDelaySeconds, sourceNote, sellerDealsWarning, truncatedNote } = settings;

  const maxTotal = keywords.length * perKeywordCount;
  const estimatedMinutes = Math.max(1, Math.round((keywords.length * (11 + perKeywordCount * productDelaySeconds)) / 60));
  const rocketNote = rocketOnly ? " (로켓 배지 상품만)" : "";

  const ok = window.confirm(
    `${sourceNote} 키워드 ${keywords.length}개 × 키워드당 최대 ${perKeywordCount}개${rocketNote} = 최대 ${maxTotal}개의 상품 탭을 순서대로 엽니다 (판매자정보는 캡처하지 않습니다).\n한 번에 한 탭씩만 열고, 탭 사이 약 ${productDelaySeconds}초씩 쉬면서 진행합니다(예상 약 ${estimatedMinutes}분). 탭은 닫지 않고 그대로 열어둡니다. 팝업을 닫아도 계속됩니다.\n쿠팡이 접근을 차단하면 자동으로 즉시 멈춥니다.${sellerDealsWarning}${truncatedNote}\n다 열리면 "열려있는 쿠팡 상품 탭 모두 캡처"로 직접 수집하세요.\n시작할까요?`
  );
  if (!ok) return;

  const response = await chrome.runtime.sendMessage({
    type: "OPEN_KEYWORD_PRODUCT_TABS",
    keywords,
    perKeywordCount,
    rocketOnly,
    source,
    productDelaySeconds,
  });
  if (response && response.ok === false) {
    setStatus("이미 다른 작업이 진행 중입니다.", "error");
    return;
  }
  setStatus("상품 탭을 순서대로 여는 중입니다.", "ok");
}

// Chains "키워드로 상품 탭만 순서대로 열기" and "열려있는 쿠팡 상품 탭
// 모두 캡처" (with auto-close on) into a repeating cycle — matches the
// manual routine the user described: open tabs for a couple of
// keywords, capture+close them, repeat. Shares the same keyword/source/
// rocket/pace settings as the two buttons above it.
async function handleRepeatCycleStart() {
  const settings = readKeywordFormSettings();
  if (!settings) return;
  const { keywords, perKeywordCount, rocketOnly, source, productDelaySeconds, sourceNote, sellerDealsWarning, truncatedNote } = settings;

  const intervalInput = document.getElementById("repeatIntervalMinutes");
  const maxCyclesInput = document.getElementById("repeatMaxCycles");

  let cycleIntervalMinutes = parseInt(intervalInput.value, 10);
  if (!Number.isFinite(cycleIntervalMinutes) || cycleIntervalMinutes < 1) cycleIntervalMinutes = 15;
  intervalInput.value = String(cycleIntervalMinutes);

  let maxCycles = parseInt(maxCyclesInput.value, 10);
  if (!Number.isFinite(maxCycles) || maxCycles < 1) maxCycles = 20;
  maxCyclesInput.value = String(maxCycles);

  const rocketNote = rocketOnly ? " (로켓 배지 상품만)" : "";
  const ok = window.confirm(
    `${sourceNote} 키워드 ${keywords.length}개${rocketNote}로 "상품 탭 열기 → 열려있는 탭 캡처하고 닫기"를 ${cycleIntervalMinutes}분 간격으로 최대 ${maxCycles}회 반복합니다.\n` +
      `팝업을 닫아도 계속됩니다. 쿠팡이 접근을 차단하면 자동으로 즉시 멈춥니다. 언제든 "중지" 버튼으로 멈출 수 있습니다.${sellerDealsWarning}${truncatedNote}\n시작할까요?`
  );
  if (!ok) return;

  const response = await chrome.runtime.sendMessage({
    type: "START_REPEAT_CYCLE",
    keywords,
    perKeywordCount,
    rocketOnly,
    source,
    productDelaySeconds,
    cycleIntervalMinutes,
    maxCycles,
  });
  if (response && response.ok === false) {
    setStatus("이미 다른 작업이 진행 중입니다.", "error");
    return;
  }
  setStatus("자동 반복 실행을 시작했습니다.", "ok");
  renderRepeatCycleStatus();
}

async function renderRepeatCycleStatus() {
  const state = await chrome.runtime.sendMessage({ type: "GET_REPEAT_CYCLE_STATUS" });
  const el = document.getElementById("repeatCycleProgress");
  const startBtn = document.getElementById("repeatCycleStartBtn");
  if (!state || !state.running) {
    startBtn.disabled = false;
    if (state && state.error === "blocked") {
      el.innerHTML = `<b class="blocked-warning">쿠팡이 자동 접근을 차단한 것으로 보여 반복 실행을 멈췄습니다.</b> (총 ${state.cycleCount}회 반복됨)`;
    } else if (state && state.error === "cancelled") {
      el.textContent = `중지됨: 총 ${state.cycleCount}회 반복됨`;
    } else if (state && state.cycleCount > 0) {
      el.textContent = `반복 실행 종료: 총 ${state.cycleCount}회 반복됨`;
    } else {
      el.textContent = "";
    }
    return;
  }
  startBtn.disabled = true;
  el.innerHTML = `자동 반복 실행 중 — <b>${state.cycleCount}</b> / ${state.maxCycles}회차, 현재: ${state.phase || "대기 중"}`;
}

async function handleBatchStop() {
  const stopBtn = document.getElementById("batchStopBtn");
  stopBtn.disabled = true;
  setStatus("중지 처리 중...", "");
  const response = await chrome.runtime.sendMessage({ type: "STOP_BATCH" });
  stopBtn.disabled = false;
  if (response && response.wasRunning === false) {
    setStatus("이미 멈춰 있습니다.", "");
    const { batchStatus } = await chrome.storage.local.get("batchStatus");
    if (batchStatus && batchStatus.running) {
      await chrome.storage.local.set({ batchStatus: { ...batchStatus, running: false, error: "interrupted" } });
    }
  } else {
    setStatus("중지 요청을 보냈습니다. 진행 중인 상품을 마치는 대로 멈춥니다.", "");
  }
}

document.addEventListener("DOMContentLoaded", async () => {
  const records = await getRecords();
  renderList(records);

  const { batchStatus } = await chrome.storage.local.get("batchStatus");
  renderBatchStatus(batchStatus);

  document.getElementById("sheetUrlInput").value = await getSheetWebAppUrl();
  renderSheetSyncStatus();
  renderNaverReviewStatus();
  renderRepeatCycleStatus();
  renderPlaceReviewStatus();
  renderPlacePhotoDownloadStatus();
  renderNaverPlaceSearchStatus();
  renderGoogleReviewStatus();
  renderGooglePhotoDownloadStatus();
  renderImageCollectStatus();
  renderSiteCaptureStatus();
  renderMetaCollectStatus();

  if (batchStatus && batchStatus.running) {
    // The stored state says a batch is running; ping the background
    // worker so it can wake up (if Chrome terminated it) and repair
    // stale "running" state left over from an interrupted batch.
    chrome.runtime.sendMessage({ type: "PING" }, () => void chrome.runtime.lastError);
  }

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.batchStatus) renderBatchStatus(changes.batchStatus.newValue);
    if (changes.naverReviewStatus) renderNaverReviewStatus();
    if (changes.repeatCycleState) renderRepeatCycleStatus();
    if (changes.placeReviewStatus) renderPlaceReviewStatus();
    if (changes.placePhotoDownloadStatus) renderPlacePhotoDownloadStatus();
    if (changes.naverPlaceSearchStatus) renderNaverPlaceSearchStatus();
    if (changes.googleReviewStatus) renderGoogleReviewStatus();
    if (changes.googlePhotoDownloadStatus) renderGooglePhotoDownloadStatus();
    if (changes.imageCollectStatus) renderImageCollectStatus();
    if (changes.siteCaptureStatus) renderSiteCaptureStatus();
    if (changes.metaCollectStatus) renderMetaCollectStatus();
    if (changes.records) {
      renderList(Array.isArray(changes.records.newValue) ? changes.records.newValue : []);
      renderSheetSyncStatus();
    }
  });

  document.getElementById("captureBtn").addEventListener("click", handleCapture);
  document.getElementById("captureOpenTabsBtn").addEventListener("click", handleCaptureOpenTabs);
  document.getElementById("downloadBtn").addEventListener("click", handleDownload);
  document.getElementById("clearBtn").addEventListener("click", handleClear);
  document.getElementById("dedupeBtn").addEventListener("click", handleDedupeExisting);
  document.getElementById("openMailComposerBtn").addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("mail-composer.html") });
  });
  document.getElementById("batchStartBtn").addEventListener("click", handleBatchStart);
  document.getElementById("keywordStartBtn").addEventListener("click", handleKeywordStart);
  document.getElementById("keywordOpenTabsBtn").addEventListener("click", handleKeywordOpenTabs);
  document.getElementById("repeatCycleStartBtn").addEventListener("click", handleRepeatCycleStart);
  document.getElementById("batchStopBtn").addEventListener("click", handleBatchStop);
  document.getElementById("saveSheetUrlBtn").addEventListener("click", handleSaveSheetUrl);
  document.getElementById("syncNowBtn").addEventListener("click", handleSyncNow);
  document.getElementById("naverReviewStartBtn").addEventListener("click", handleNaverReviewStart);
  document.getElementById("naverReviewStopBtn").addEventListener("click", handleNaverReviewStop);
  document.getElementById("naverReviewDownloadBtn").addEventListener("click", handleNaverReviewDownload);
  document.getElementById("placeReviewStartBtn").addEventListener("click", handlePlaceReviewStart);
  document.getElementById("placeReviewStopBtn").addEventListener("click", handlePlaceReviewStop);
  document.getElementById("placeReviewDownloadBtn").addEventListener("click", handlePlaceReviewDownload);
  document.getElementById("naverPlaceSearchStartBtn").addEventListener("click", handleNaverPlaceSearchStart);
  document.getElementById("naverPlaceSearchStopBtn").addEventListener("click", handleNaverPlaceSearchStop);
  document.getElementById("naverPlaceSearchDownloadBtn").addEventListener("click", handleNaverPlaceSearchDownload);
  document.getElementById("naverPlaceSearchClearBtn").addEventListener("click", handleNaverPlaceSearchClear);
  document.getElementById("placeReviewPhotosDownloadBtn").addEventListener("click", handlePlaceReviewPhotosDownload);
  document.getElementById("imageCollectFindBtn").addEventListener("click", handleImageCollectFind);
  document.getElementById("imageCollectStartBtn").addEventListener("click", handleImageCollectStart);
  document.getElementById("siteCaptureStartBtn").addEventListener("click", handleSiteCaptureStart);
  document.getElementById("metaCollectStartBtn").addEventListener("click", handleMetaCollectStart);
  document.getElementById("googleReviewStartBtn").addEventListener("click", handleGoogleReviewStart);
  document.getElementById("googleReviewStopBtn").addEventListener("click", handleGoogleReviewStop);
  document.getElementById("googleReviewCollectBtn").addEventListener("click", handleGoogleReviewCollect);
  document.getElementById("googleReviewClearBtn").addEventListener("click", handleGoogleReviewClear);
  document.getElementById("googleReviewDownloadBtn").addEventListener("click", handleGoogleReviewDownload);
  document.getElementById("googleReviewPhotosDownloadBtn").addEventListener("click", handleGoogleReviewPhotosDownload);
  document.getElementById("openBlogWriterBtn").addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("blog-writer.html") });
  });
  document.getElementById("openThreadsWriterBtn").addEventListener("click", () => {
    chrome.tabs.create({ url: chrome.runtime.getURL("threads-writer.html") });
  });
});
