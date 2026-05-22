require("dotenv").config();

const express = require("express");
const axios = require("axios");
const cron = require("node-cron");
const sqlite3 = require("sqlite3");
const { open } = require("sqlite");
const crypto = require("crypto");
const cookieParser = require("cookie-parser");
const multer = require("multer");
const FormData = require("form-data");
const fs = require("fs");
const path = require("path");

const app = express();

app.use(express.urlencoded({ extended: true, limit: "50mb" }));
app.use(express.json({ limit: "50mb" }));
app.use(cookieParser());

let db;

/**
 * 업로드 폴더 설정
 */
const uploadDir = path.join(__dirname, "uploads");

if (!fs.existsSync(uploadDir)) {
  fs.mkdirSync(uploadDir);
}

const storage = multer.diskStorage({
  destination: function (req, file, cb) {
    cb(null, uploadDir);
  },
  filename: function (req, file, cb) {
    const ext = path.extname(file.originalname) || ".jpg";
    const filename = `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${ext}`;
    cb(null, filename);
  },
});

const upload = multer({
  storage,
  limits: {
    fileSize: 10 * 1024 * 1024,
    files: 10,
  },
});

/**
 * DB 초기화
 */
async function initDb() {
  db = await open({
    filename: "./app.db",
    driver: sqlite3.Database,
  });

  await db.exec(`
    CREATE TABLE IF NOT EXISTS naver_tokens (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      refresh_token TEXT NOT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS scheduled_posts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      clubid TEXT NOT NULL,
      menuid TEXT NOT NULL,
      headid TEXT,
      subject TEXT NOT NULL,
      content TEXT NOT NULL,
      image_paths TEXT,
      enabled INTEGER DEFAULT 1,
      last_run_key TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );

    CREATE TABLE IF NOT EXISTS post_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      scheduled_post_id INTEGER,
      run_type TEXT,
      status TEXT NOT NULL,
      article_id TEXT,
      article_url TEXT,
      error_code TEXT,
      error_message TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);

  /**
   * 기존 app.db를 쓰고 있는 경우 누락 칼럼 자동 추가
   */
  const columns = await db.all("PRAGMA table_info(scheduled_posts)");

  const hasImagePaths = columns.some((col) => col.name === "image_paths");
  const hasHeadid = columns.some((col) => col.name === "headid");

  if (!hasImagePaths) {
    await db.run("ALTER TABLE scheduled_posts ADD COLUMN image_paths TEXT");
  }

  if (!hasHeadid) {
    await db.run("ALTER TABLE scheduled_posts ADD COLUMN headid TEXT");
  }
}

/**
 * HTML 출력용 이스케이프
 */
function escapeHtml(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

/**
 * HTML 속성용 이스케이프
 */
function escapeAttr(value = "") {
  return String(value)
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

/**
 * 네이버 OAuth state 생성
 */
function makeState() {
  return crypto.randomBytes(16).toString("hex");
}

/**
 * 네이버 카페 API 한글 깨짐 방지용 인코딩
 */
function naverCafeEncode(value = "") {
  return encodeURIComponent(
    encodeURIComponent(String(value)).replace(/%20/g, "+")
  );
}

/**
 * JSON 파싱 안전 처리
 */
function safeJsonParse(value, fallback = []) {
  try {
    if (!value) return fallback;
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

/**
 * contenteditable에 붙여넣은 data:image 이미지를 파일로 저장
 */
function saveDataUrlImage(dataUrl) {
  const match = dataUrl.match(
    /^data:image\/(png|jpeg|jpg|gif|webp);base64,(.+)$/i
  );

  if (!match) return null;

  const type = match[1].toLowerCase();
  const base64Data = match[2];

  const extMap = {
    jpeg: "jpg",
    jpg: "jpg",
    png: "png",
    gif: "gif",
    webp: "webp",
  };

  const ext = extMap[type] || "jpg";
  const filename = `${Date.now()}-${crypto.randomBytes(8).toString("hex")}.${ext}`;
  const fullPath = path.join(uploadDir, filename);

  fs.writeFileSync(fullPath, Buffer.from(base64Data, "base64"));

  return path.join("uploads", filename);
}

/**
 * HTML 본문 안에 data:image가 있으면 파일로 저장하고,
 * 본문에서는 data:image img 태그를 제거
 */
function extractDataUrlImagesFromContent(content = "") {
  let imagePaths = [];

  const cleanedContent = String(content).replace(
    /<img[^>]+src=["'](data:image\/(?:png|jpeg|jpg|gif|webp);base64,[^"']+)["'][^>]*>/gi,
    function (fullMatch, dataUrl) {
      const savedPath = saveDataUrlImage(dataUrl);

      if (savedPath) {
        imagePaths.push(savedPath);
        return "<br>";
      }

      return "";
    }
  );

  return {
    content: cleanedContent,
    imagePaths,
  };
}

/**
 * 현재 첨부 이미지 HTML
 */
function renderImageList(imagePaths = []) {
  if (!imagePaths.length) {
    return `<p class="notice">현재 첨부된 이미지가 없습니다.</p>`;
  }

  return `
    <div class="image-list">
      ${imagePaths
        .map((imgPath, index) => {
          const src = "/" + imgPath.replaceAll("\\", "/");

          return `
            <div class="image-item">
              <img src="${escapeAttr(src)}" alt="첨부 이미지 ${index + 1}" />
              <div>이미지 ${index + 1}</div>
            </div>
          `;
        })
        .join("")}
    </div>
  `;
}

/**
 * uploads 폴더 정적 제공
 */
app.use("/uploads", express.static(uploadDir));

/**
 * 메인 화면
 */
app.get("/", async (req, res) => {
  const token = await db.get(
    "SELECT * FROM naver_tokens ORDER BY id DESC LIMIT 1"
  );

  const post = await db.get(
    "SELECT * FROM scheduled_posts ORDER BY id DESC LIMIT 1"
  );

  const logs = await db.all(
    "SELECT * FROM post_logs ORDER BY id DESC LIMIT 20"
  );

  const imagePaths = safeJsonParse(post?.image_paths, []);
  const savedContent = post?.content || "";

  res.send(`
    <html>
      <head>
        <meta charset="utf-8" />
        <title>네이버 카페 예약 글쓰기</title>
        <style>
          body {
            font-family: Arial, sans-serif;
            background: #f6f7f9;
            margin: 0;
            padding: 40px;
            color: #222;
            line-height: 1.5;
          }

          .container {
            max-width: 980px;
            margin: 0 auto;
          }

          h1 {
            margin: 0 0 24px;
            font-size: 30px;
          }

          h2 {
            margin-top: 0;
            font-size: 21px;
          }

          input,
          textarea {
            width: 100%;
            box-sizing: border-box;
            padding: 11px 12px;
            font-size: 14px;
            border: 1px solid #d6d9dd;
            border-radius: 8px;
            outline: none;
          }

          input:focus,
          textarea:focus,
          #editor:focus {
            border-color: #03c75a;
          }

          button {
            padding: 11px 18px;
            border: none;
            border-radius: 8px;
            cursor: pointer;
            font-weight: bold;
            font-size: 14px;
          }

          .box {
            background: #fff;
            padding: 24px;
            border: 1px solid #e4e6ea;
            margin-bottom: 20px;
            border-radius: 14px;
            box-shadow: 0 4px 14px rgba(0, 0, 0, 0.04);
          }

          .ok {
            color: #03c75a;
            font-weight: bold;
          }

          .bad {
            color: #ef4444;
            font-weight: bold;
          }

          .btn-primary {
            background: #03c75a;
            color: #fff;
          }

          .btn-dark {
            background: #333;
            color: #fff;
          }

          .btn-link {
            display: inline-block;
            padding: 11px 18px;
            border-radius: 8px;
            background: #03c75a;
            color: #fff;
            text-decoration: none;
            font-weight: bold;
          }

          .notice {
            font-size: 13px;
            color: #666;
            margin-top: 10px;
          }

          .warning {
            background: #fff8e6;
            border: 1px solid #f5d97b;
            color: #6b4e00;
            padding: 12px 14px;
            border-radius: 8px;
            font-size: 13px;
            margin-top: 12px;
          }

          label {
            font-weight: bold;
          }

          .form-row {
            margin-bottom: 16px;
          }

          pre {
            background: #f5f5f5;
            padding: 16px;
            overflow: auto;
            white-space: pre-wrap;
            border-radius: 10px;
            font-size: 13px;
          }

          .checkbox-label {
            display: flex;
            align-items: center;
            gap: 8px;
            font-weight: bold;
          }

          .checkbox-label input {
            width: auto;
          }

          #editor {
            min-height: 300px;
            border: 1px solid #d6d9dd;
            border-radius: 8px;
            padding: 16px;
            background: #fff;
            outline: none;
            line-height: 1.65;
            overflow: auto;
          }

          #editor img {
            max-width: 100%;
            height: auto;
          }

          .toolbar {
            display: flex;
            gap: 8px;
            flex-wrap: wrap;
            margin-bottom: 10px;
          }

          .toolbar button {
            padding: 8px 11px;
            background: #eef0f3;
            color: #222;
            font-size: 13px;
          }

          .image-list {
            display: flex;
            gap: 12px;
            flex-wrap: wrap;
            margin-top: 10px;
          }

          .image-item {
            width: 120px;
            border: 1px solid #e4e6ea;
            border-radius: 10px;
            padding: 8px;
            background: #fafafa;
            text-align: center;
            font-size: 12px;
            color: #555;
          }

          .image-item img {
            width: 100%;
            height: 90px;
            object-fit: cover;
            border-radius: 7px;
            display: block;
            margin-bottom: 6px;
          }

          .small-check {
            display: flex;
            align-items: center;
            gap: 8px;
            font-weight: normal;
            margin-top: 10px;
          }

          .small-check input {
            width: auto;
          }

          .grid-2 {
            display: grid;
            grid-template-columns: 1fr 1fr;
            gap: 16px;
          }

          @media (max-width: 720px) {
            .grid-2 {
              grid-template-columns: 1fr;
            }

            body {
              padding: 20px;
            }
          }
        </style>
      </head>

      <body>
        <div class="container">
          <h1>네이버 카페 예약 글쓰기 MVP</h1>

          <div class="box">
            <h2>1. 네이버 로그인 연결</h2>

            ${
              token
                ? `<p class="ok">네이버 로그인 연결 완료</p>`
                : `<p class="bad">네이버 로그인 미연결</p>`
            }

            <a class="btn-link" href="/auth/naver">네이버 로그인 연결하기</a>
          </div>

          <div class="box">
            <h2>2. 예약글 설정</h2>

            <form method="POST" action="/settings" enctype="multipart/form-data" id="settingsForm">
              <div class="grid-2">
                <div class="form-row">
                  <label>카페 clubid (콜럼버스 21771881)</label><br/>
                  <input
                    name="clubid"
                    value="${escapeHtml(post?.clubid || "")}"
                    placeholder="예: 12345678"
                  />
                </div>

                <div class="form-row">
                  <label>게시판 menuid (콜럼버스 홍보 157)</label><br/>
                  <input
                    name="menuid"
                    value="${escapeHtml(post?.menuid || "")}"
                    placeholder="예: 12"
                  />
                </div>
              </div>

              <div class="form-row">
                <label>말머리 headid</label><br/>
                <input
                  name="headid"
                  value="${escapeHtml(post?.headid || "")}"
                  placeholder="예: 홍보 말머리의 headid 숫자"
                />
                <p class="notice">
                  게시판 말머리에서 “홍보”를 선택했을 때 들어가는 headid 값을 입력하세요.
                  비워두면 말머리 없이 등록됩니다.
                </p>
              </div>

              <div class="form-row">
                <label>제목</label><br/>
                <input
                  name="subject"
                  value="${escapeHtml(post?.subject || "")}"
                  placeholder="게시글 제목"
                />
              </div>

              <div class="form-row">
                <label>본문 HTML 편집</label>

                <div class="toolbar">
                  <button type="button" onclick="formatText('bold')">굵게</button>
                  <button type="button" onclick="formatText('underline')">밑줄</button>
                  <button type="button" onclick="formatText('insertUnorderedList')">목록</button>
                  <button type="button" onclick="insertLine()">줄바꿈</button>
                  <button type="button" onclick="clearEditor()">본문 비우기</button>
                </div>

                <div id="editor" contenteditable="true"></div>

                <input type="hidden" name="content" id="contentInput" />

                <p class="notice">
                  이전 네이버 카페 게시글을 복사해서 위 박스에 붙여넣으면 글자 스타일, 줄바꿈, 링크, 일부 이미지를 HTML 형태로 최대한 유지합니다.
                </p>

                <div class="warning">
                  이미지가 붙여넣기만으로 안 올라가는 경우가 있습니다. 가장 안정적인 방법은 아래 “이미지 첨부”에 이미지 파일을 직접 추가하는 방식입니다.
                </div>
              </div>

              <div class="form-row">
                <label>이미지 첨부</label><br/>
                <input type="file" name="images" multiple accept="image/*" />

                <p class="notice">
                  새 이미지를 첨부하면 기존 첨부 이미지는 새 이미지로 교체됩니다.
                  새 이미지를 첨부하지 않으면 기존 이미지를 유지합니다.
                </p>

                <label class="small-check">
                  <input type="checkbox" name="clear_images" value="1" />
                  기존 첨부 이미지 삭제
                </label>

                ${renderImageList(imagePaths)}
              </div>

              <div class="form-row">
                <label class="checkbox-label">
                  <input
                    type="checkbox"
                    name="enabled"
                    ${post?.enabled ? "checked" : ""}
                  />
                  매주 일요일 23:59:58 자동등록 ON
                </label>
              </div>

              <button class="btn-primary" type="submit">저장</button>
            </form>

            <p class="notice">
              저장 후 테스트 등록을 누르면 실제 네이버 카페에 글이 올라갑니다.
            </p>
          </div>

          <div class="box">
            <h2>3. 테스트 등록</h2>

            <form method="POST" action="/test-post">
              <button class="btn-dark" type="submit">지금 테스트 등록</button>
            </form>

            <p class="notice">
              테스트 등록도 실제 게시글 등록입니다. 테스트 후 필요하면 카페에서 삭제하세요.
            </p>
          </div>

          <div class="box">
            <h2>4. 최근 로그</h2>
            <pre>${escapeHtml(JSON.stringify(logs, null, 2))}</pre>
          </div>
        </div>

        <script>
          const editor = document.getElementById("editor");
          const form = document.getElementById("settingsForm");
          const contentInput = document.getElementById("contentInput");

          const savedContent = ${JSON.stringify(savedContent)};
          editor.innerHTML = savedContent || "";

          function formatText(command) {
            document.execCommand(command, false, null);
            editor.focus();
          }

          function insertLine() {
            document.execCommand("insertHTML", false, "<br>");
            editor.focus();
          }

          function clearEditor() {
            if (confirm("본문 내용을 모두 비울까요?")) {
              editor.innerHTML = "";
            }
          }

          form.addEventListener("submit", function () {
            contentInput.value = editor.innerHTML.trim();
          });

          /**
           * 클립보드 이미지 붙여넣기 보조
           */
          editor.addEventListener("paste", function (event) {
            const items = event.clipboardData && event.clipboardData.items;
            if (!items) return;

            let hasImageFile = false;

            for (const item of items) {
              if (item.type && item.type.indexOf("image") === 0) {
                hasImageFile = true;
                const file = item.getAsFile();

                if (file) {
                  const reader = new FileReader();

                  reader.onload = function (e) {
                    const img = document.createElement("img");
                    img.src = e.target.result;
                    img.style.maxWidth = "100%";
                    img.style.height = "auto";

                    editor.appendChild(img);
                    editor.appendChild(document.createElement("br"));
                  };

                  reader.readAsDataURL(file);
                }
              }
            }

            if (hasImageFile) {
              event.preventDefault();
            }
          });
        </script>
      </body>
    </html>
  `);
});

/**
 * 네이버 로그인 시작
 */
app.get("/auth/naver", (req, res) => {
  const state = makeState();

  res.cookie("naver_oauth_state", state, {
    httpOnly: true,
    sameSite: "lax",
  });

  const url = new URL("https://nid.naver.com/oauth2.0/authorize");

  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", process.env.NAVER_CLIENT_ID);
  url.searchParams.set("redirect_uri", process.env.NAVER_CALLBACK_URL);
  url.searchParams.set("state", state);

  res.redirect(url.toString());
});

/**
 * 네이버 로그인 콜백
 */
app.get("/auth/naver/callback", async (req, res) => {
  const { code, state, error, error_description } = req.query;

  if (error) {
    return res.status(400).send(`
      <html>
        <head><meta charset="utf-8" /></head>
        <body>
          <h3>네이버 로그인 실패</h3>
          <p>${escapeHtml(error_description || error)}</p>
          <a href="/">돌아가기</a>
        </body>
      </html>
    `);
  }

  if (!state || state !== req.cookies.naver_oauth_state) {
    return res.status(400).send(`
      <html>
        <head><meta charset="utf-8" /></head>
        <body>
          <h3>state 검증 실패</h3>
          <p>네이버 로그인 요청이 올바르지 않습니다.</p>
          <a href="/">돌아가기</a>
        </body>
      </html>
    `);
  }

  try {
    const tokenRes = await axios.get("https://nid.naver.com/oauth2.0/token", {
      params: {
        grant_type: "authorization_code",
        client_id: process.env.NAVER_CLIENT_ID,
        client_secret: process.env.NAVER_CLIENT_SECRET,
        code,
        state,
      },
    });

    const { refresh_token } = tokenRes.data;

    if (!refresh_token) {
      return res.status(400).send(`
        <html>
          <head><meta charset="utf-8" /></head>
          <body>
            <h3>refresh_token을 받지 못했습니다.</h3>
            <p>다시 네이버 로그인 연결을 시도해 주세요.</p>
            <pre>${escapeHtml(JSON.stringify(tokenRes.data, null, 2))}</pre>
            <a href="/">돌아가기</a>
          </body>
        </html>
      `);
    }

    await db.run("DELETE FROM naver_tokens");

    await db.run(
      "INSERT INTO naver_tokens (refresh_token) VALUES (?)",
      refresh_token
    );

    res.redirect("/");
  } catch (err) {
    res.status(500).send(`
      <html>
        <head><meta charset="utf-8" /></head>
        <body>
          <h3>토큰 발급 실패</h3>
          <pre>${escapeHtml(
            JSON.stringify(err.response?.data || err.message, null, 2)
          )}</pre>
          <a href="/">돌아가기</a>
        </body>
      </html>
    `);
  }
});

/**
 * 예약글 저장
 */
app.post("/settings", upload.array("images", 10), async (req, res) => {
  const { clubid, menuid, headid, subject } = req.body;
  let { content } = req.body;
  const enabled = req.body.enabled ? 1 : 0;
  const clearImages = req.body.clear_images === "1";

  if (!clubid || !menuid || !subject || !content) {
    return res.status(400).send(`
      <html>
        <head><meta charset="utf-8" /></head>
        <body>
          <h3>입력값 부족</h3>
          <p>clubid, menuid, 제목, 본문은 필수입니다.</p>
          <a href="/">돌아가기</a>
        </body>
      </html>
    `);
  }

  const existing = await db.get(
    "SELECT * FROM scheduled_posts ORDER BY id DESC LIMIT 1"
  );

  const uploadedImagePaths = (req.files || []).map((file) => {
    return path.join("uploads", file.filename);
  });

  /**
   * 본문에 붙여넣은 data:image를 파일로 저장
   */
  const extracted = extractDataUrlImagesFromContent(content);
  content = extracted.content;

  let finalImagePaths = [];

  if (clearImages) {
    finalImagePaths = [];
  } else if (uploadedImagePaths.length > 0 || extracted.imagePaths.length > 0) {
    finalImagePaths = [...uploadedImagePaths, ...extracted.imagePaths];
  } else if (existing) {
    finalImagePaths = safeJsonParse(existing.image_paths, []);
  }

  if (existing) {
    await db.run(
      `
      UPDATE scheduled_posts
      SET
        clubid = ?,
        menuid = ?,
        headid = ?,
        subject = ?,
        content = ?,
        image_paths = ?,
        enabled = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
      `,
      clubid,
      menuid,
      headid || "",
      subject,
      content,
      JSON.stringify(finalImagePaths),
      enabled,
      existing.id
    );
  } else {
    await db.run(
      `
      INSERT INTO scheduled_posts
      (clubid, menuid, headid, subject, content, image_paths, enabled)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      `,
      clubid,
      menuid,
      headid || "",
      subject,
      content,
      JSON.stringify(finalImagePaths),
      enabled
    );
  }

  res.redirect("/");
});

/**
 * refresh_token으로 access_token 재발급
 */
async function refreshAccessToken() {
  const tokenRow = await db.get(
    "SELECT * FROM naver_tokens ORDER BY id DESC LIMIT 1"
  );

  if (!tokenRow) {
    throw new Error("네이버 로그인이 연결되어 있지 않습니다.");
  }

  const tokenRes = await axios.get("https://nid.naver.com/oauth2.0/token", {
    params: {
      grant_type: "refresh_token",
      client_id: process.env.NAVER_CLIENT_ID,
      client_secret: process.env.NAVER_CLIENT_SECRET,
      refresh_token: tokenRow.refresh_token,
    },
  });

  if (!tokenRes.data.access_token) {
    throw new Error("access_token 재발급 실패");
  }

  return tokenRes.data.access_token;
}

/**
 * 성공 로그 저장
 */
async function saveSuccessLog({ scheduledPostId, runType, apiData }) {
  const result = apiData?.message?.result || apiData?.result || {};

  await db.run(
    `
    INSERT INTO post_logs
    (
      scheduled_post_id,
      run_type,
      status,
      article_id,
      article_url,
      error_message
    )
    VALUES (?, ?, ?, ?, ?, ?)
    `,
    scheduledPostId,
    runType,
    "success",
    result.articleId || null,
    result.articleUrl || null,
    JSON.stringify(apiData)
  );
}

/**
 * 실패 로그 저장
 */
async function saveFailedLog({ scheduledPostId, runType, errorData }) {
  await db.run(
    `
    INSERT INTO post_logs
    (
      scheduled_post_id,
      run_type,
      status,
      error_code,
      error_message
    )
    VALUES (?, ?, ?, ?, ?)
    `,
    scheduledPostId,
    runType,
    "failed",
    errorData?.error || errorData?.message?.error?.code || null,
    JSON.stringify(errorData)
  );
}

/**
 * 네이버 카페 글쓰기 API 호출
 */
async function writeCafePost({
  scheduledPostId,
  runType,
  clubid,
  menuid,
  headid = "",
  subject,
  content,
  imagePaths = [],
}) {
  const accessToken = await refreshAccessToken();

  const url = `https://openapi.naver.com/v1/cafe/${clubid}/menu/${menuid}/articles`;

  const hasImages = imagePaths && imagePaths.length > 0;
  const cleanHeadid = String(headid || "").trim();

  try {
    /**
     * 이미지가 있으면 multipart/form-data 방식
     */
    if (hasImages) {
      const form = new FormData();

      form.append("subject", naverCafeEncode(subject));
      form.append("content", naverCafeEncode(content));

      if (cleanHeadid) {
        form.append("headid", naverCafeEncode(cleanHeadid));
      }

      form.append("openyn", "false");
      form.append("searchopen", "false");
      form.append("replyyn", "true");
      form.append("scrapyn", "false");

      imagePaths.forEach((imagePath) => {
        const fullPath = path.join(__dirname, imagePath);

        if (fs.existsSync(fullPath)) {
          form.append("image", fs.createReadStream(fullPath));
        }
      });

      const apiRes = await axios.post(url, form, {
        headers: {
          Authorization: `Bearer ${accessToken}`,
          ...form.getHeaders(),
        },
        maxBodyLength: Infinity,
      });

      await saveSuccessLog({
        scheduledPostId,
        runType,
        apiData: apiRes.data,
      });

      return apiRes.data;
    }

    /**
     * 이미지가 없으면 x-www-form-urlencoded 방식
     */
    const postParams = [
      `subject=${naverCafeEncode(subject)}`,
      `content=${naverCafeEncode(content)}`,
    ];

    if (cleanHeadid) {
      postParams.push(`headid=${naverCafeEncode(cleanHeadid)}`);
    }

    postParams.push(`openyn=false`);
    postParams.push(`searchopen=false`);
    postParams.push(`replyyn=true`);
    postParams.push(`scrapyn=false`);

    const postBody = postParams.join("&");

    const apiRes = await axios.post(url, postBody, {
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/x-www-form-urlencoded",
      },
    });

    await saveSuccessLog({
      scheduledPostId,
      runType,
      apiData: apiRes.data,
    });

    return apiRes.data;
  } catch (err) {
    const errorData = err.response?.data || { message: err.message };

    await saveFailedLog({
      scheduledPostId,
      runType,
      errorData,
    });

    throw err;
  }
}

/**
 * 일요일 실행 중복 방지용 키 생성
 */
function getSundayRunKey() {
  const now = new Date();

  const formatter = new Intl.DateTimeFormat("ko-KR", {
    timeZone: "Asia/Seoul",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });

  const parts = formatter.formatToParts(now);

  const year = parts.find((p) => p.type === "year").value;
  const month = parts.find((p) => p.type === "month").value;
  const day = parts.find((p) => p.type === "day").value;

  return `${year}-${month}-${day}-SUNDAY`;
}

/**
 * 예약글 실행
 */
async function runScheduledPost() {
  const post = await db.get(`
    SELECT *
    FROM scheduled_posts
    WHERE enabled = 1
    ORDER BY id DESC
    LIMIT 1
  `);

  if (!post) {
    console.log("활성화된 예약글 없음");
    return;
  }

  const runKey = getSundayRunKey();

  if (post.last_run_key === runKey) {
    console.log("이미 이번 실행 완료:", runKey);
    return;
  }

  try {
    console.log("예약글 등록 시작:", new Date().toISOString());

    await writeCafePost({
      scheduledPostId: post.id,
      runType: "scheduled",
      clubid: post.clubid,
      menuid: post.menuid,
      headid: post.headid || "",
      subject: post.subject,
      content: post.content,
      imagePaths: safeJsonParse(post.image_paths, []),
    });

    await db.run(
      `
      UPDATE scheduled_posts
      SET
        last_run_key = ?,
        updated_at = CURRENT_TIMESTAMP
      WHERE id = ?
      `,
      runKey,
      post.id
    );

    console.log("예약글 등록 성공");
  } catch (err) {
    console.error("예약글 등록 실패:", err.response?.data || err.message);
  }
}

/**
 * 테스트 등록
 */
app.post("/test-post", async (req, res) => {
  const post = await db.get(
    "SELECT * FROM scheduled_posts ORDER BY id DESC LIMIT 1"
  );

  if (!post) {
    return res.status(400).send(`
      <html>
        <head>
          <meta charset="utf-8" />
          <title>예약글 설정 없음</title>
          <style>
            body {
              font-family: Arial, sans-serif;
              background: #f6f7f9;
              margin: 0;
              padding: 40px;
            }

            .card {
              max-width: 620px;
              margin: 80px auto;
              background: #fff;
              border-radius: 14px;
              padding: 36px;
              box-shadow: 0 8px 24px rgba(0, 0, 0, 0.08);
              text-align: center;
            }

            .icon {
              font-size: 42px;
              margin-bottom: 14px;
            }

            h1 {
              font-size: 24px;
              margin: 0 0 12px;
            }

            p {
              color: #555;
              line-height: 1.6;
            }

            .btn {
              display: inline-block;
              margin-top: 22px;
              padding: 12px 20px;
              border-radius: 8px;
              background: #03c75a;
              color: #fff;
              text-decoration: none;
              font-weight: bold;
            }
          </style>
        </head>

        <body>
          <div class="card">
            <div class="icon">⚠️</div>
            <h1>예약글 설정이 없습니다</h1>
            <p>먼저 카페 ID, 게시판 ID, 제목, 본문을 저장해 주세요.</p>
            <a class="btn" href="/">돌아가기</a>
          </div>
        </body>
      </html>
    `);
  }

  try {
    const result = await writeCafePost({
      scheduledPostId: post.id,
      runType: "test",
      clubid: post.clubid,
      menuid: post.menuid,
      headid: post.headid || "",
      subject: post.subject,
      content: post.content,
      imagePaths: safeJsonParse(post.image_paths, []),
    });

    const resultData = result?.message?.result || result?.result || {};
    const articleUrl = resultData.articleUrl || "";
    const articleId = resultData.articleId || "";
    const cafeUrl = resultData.cafeUrl || "";
    const msg = resultData.msg || "Success";

    res.send(`
      <html>
        <head>
          <meta charset="utf-8" />
          <title>테스트 등록 성공</title>
          <style>
            body {
              font-family: Arial, sans-serif;
              background: #f6f7f9;
              margin: 0;
              padding: 40px;
              color: #222;
            }

            .card {
              max-width: 720px;
              margin: 70px auto;
              background: #fff;
              border-radius: 16px;
              padding: 38px;
              box-shadow: 0 8px 24px rgba(0, 0, 0, 0.08);
            }

            .success-icon {
              width: 58px;
              height: 58px;
              border-radius: 50%;
              background: #03c75a;
              color: #fff;
              display: flex;
              align-items: center;
              justify-content: center;
              font-size: 30px;
              font-weight: bold;
              margin-bottom: 20px;
            }

            h1 {
              margin: 0 0 10px;
              font-size: 28px;
            }

            .desc {
              color: #555;
              margin-bottom: 28px;
              line-height: 1.6;
            }

            .info-box {
              background: #f8f9fb;
              border: 1px solid #e5e7eb;
              border-radius: 12px;
              padding: 18px;
              margin-bottom: 24px;
            }

            .row {
              display: flex;
              padding: 10px 0;
              border-bottom: 1px solid #e8eaed;
            }

            .row:last-child {
              border-bottom: none;
            }

            .label {
              width: 110px;
              color: #777;
              font-weight: bold;
              flex-shrink: 0;
            }

            .value {
              color: #222;
              word-break: break-all;
            }

            .btn-wrap {
              display: flex;
              gap: 10px;
              flex-wrap: wrap;
            }

            .btn {
              display: inline-block;
              padding: 12px 18px;
              border-radius: 9px;
              text-decoration: none;
              font-weight: bold;
              border: none;
              cursor: pointer;
            }

            .btn-primary {
              background: #03c75a;
              color: #fff;
            }

            .btn-secondary {
              background: #eef0f3;
              color: #222;
            }

            details {
              margin-top: 24px;
              color: #555;
            }

            pre {
              background: #f5f5f5;
              padding: 16px;
              border-radius: 10px;
              overflow: auto;
              white-space: pre-wrap;
              font-size: 13px;
              text-align: left;
            }
          </style>
        </head>

        <body>
          <div class="card">
            <div class="success-icon">✓</div>

            <h1>테스트 등록 성공</h1>

            <p class="desc">
              네이버 카페에 테스트 게시글이 정상적으로 등록되었습니다.
            </p>

            <div class="info-box">
              <div class="row">
                <div class="label">상태</div>
                <div class="value">${escapeHtml(msg)}</div>
              </div>

              <div class="row">
                <div class="label">카페</div>
                <div class="value">${escapeHtml(cafeUrl)}</div>
              </div>

              <div class="row">
                <div class="label">게시글 ID</div>
                <div class="value">${escapeHtml(articleId)}</div>
              </div>

              <div class="row">
                <div class="label">게시글 URL</div>
                <div class="value">
                  ${
                    articleUrl
                      ? `<a href="${escapeAttr(articleUrl)}" target="_blank">${escapeHtml(articleUrl)}</a>`
                      : "URL 없음"
                  }
                </div>
              </div>
            </div>

            <div class="btn-wrap">
              <a class="btn btn-secondary" href="/">돌아가기</a>

              ${
                articleUrl
                  ? `<a class="btn btn-primary" href="${escapeAttr(articleUrl)}" target="_blank">게시글 확인하기</a>`
                  : ""
              }
            </div>

            <details>
              <summary>API 응답 자세히 보기</summary>
              <pre>${escapeHtml(JSON.stringify(result, null, 2))}</pre>
            </details>
          </div>
        </body>
      </html>
    `);
  } catch (err) {
    const errorData = err.response?.data || { message: err.message };

    res.status(500).send(`
      <html>
        <head>
          <meta charset="utf-8" />
          <title>테스트 등록 실패</title>
          <style>
            body {
              font-family: Arial, sans-serif;
              background: #f6f7f9;
              margin: 0;
              padding: 40px;
              color: #222;
            }

            .card {
              max-width: 720px;
              margin: 70px auto;
              background: #fff;
              border-radius: 16px;
              padding: 38px;
              box-shadow: 0 8px 24px rgba(0, 0, 0, 0.08);
            }

            .fail-icon {
              width: 58px;
              height: 58px;
              border-radius: 50%;
              background: #ef4444;
              color: #fff;
              display: flex;
              align-items: center;
              justify-content: center;
              font-size: 30px;
              font-weight: bold;
              margin-bottom: 20px;
            }

            h1 {
              margin: 0 0 10px;
              font-size: 28px;
            }

            .desc {
              color: #555;
              margin-bottom: 24px;
              line-height: 1.6;
            }

            .btn {
              display: inline-block;
              padding: 12px 18px;
              border-radius: 9px;
              text-decoration: none;
              font-weight: bold;
              background: #03c75a;
              color: #fff;
            }

            pre {
              background: #f5f5f5;
              padding: 16px;
              border-radius: 10px;
              overflow: auto;
              white-space: pre-wrap;
              font-size: 13px;
              margin-bottom: 24px;
            }
          </style>
        </head>

        <body>
          <div class="card">
            <div class="fail-icon">!</div>

            <h1>테스트 등록 실패</h1>

            <p class="desc">
              게시글 등록 중 문제가 발생했습니다. 아래 오류 내용을 확인해 주세요.
            </p>

            <pre>${escapeHtml(JSON.stringify(errorData, null, 2))}</pre>

            <a class="btn" href="/">돌아가기</a>
          </div>
        </body>
      </html>
    `);
  }
});

/**
 * 매주 일요일 23:59:58 한국시간 자동 실행
 */
cron.schedule(
  "58 59 23 * * 0",
  async () => {
    await runScheduledPost();
  },
  {
    timezone: "Asia/Seoul",
  }
);

/**
 * 서버 시작
 */
initDb().then(() => {
  const port = process.env.PORT || 3000;

  app.listen(port, () => {
    console.log(`Server running: http://localhost:${port}`);
  });
});