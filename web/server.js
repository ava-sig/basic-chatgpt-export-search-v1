const http = require("http");
const fs = require("fs");
const path = require("path");
const readline = require("readline");
const crypto = require("crypto");
const { execFile } = require("child_process");

const host = process.env.HOST || "127.0.0.1";
const port = process.env.PORT || 4312;
const rootDir = __dirname;
const chatsDir = process.env.CHATS_DIR ? path.resolve(process.env.CHATS_DIR) : path.resolve(rootDir, "..", "chats");
const assetsDir = process.env.ASSETS_DIR ? path.resolve(process.env.ASSETS_DIR) : path.resolve(rootDir, "..", "assets");
const provenanceDir = path.resolve(rootDir, "..", "provenance");
const imageAssetsDir = path.join(assetsDir, "images");
const audioAssetsDir = path.join(assetsDir, "audio");
const documentAssetsDir = path.join(assetsDir, "documents");
const archiveManifestPath = path.join(provenanceDir, "archives.json");
const assetManifestPath = path.join(provenanceDir, "assets.json");
const jobs = new Map();
const importJobs = new Map();
const JOB_TTL_MS = 30 * 60 * 1000;
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".avif", ".bmp", ".svg", ".tif", ".tiff"]);
const AUDIO_EXTENSIONS = new Set([".wav", ".mp3", ".m4a", ".aac", ".ogg", ".flac", ".webm"]);
const DOCUMENT_EXTENSIONS = new Set([".pdf"]);
const ARCHIVE_EXTENSIONS = [".zip", ".rar", ".tar", ".tgz", ".tar.gz", ".tar.bz2", ".tbz2", ".tar.xz", ".txz", ".7z"];
let assetIndexPromise = null;

function sha1(value) {
  return crypto.createHash("sha1").update(value).digest("hex");
}

function sendJson(res, statusCode, payload) {
  res.writeHead(statusCode, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function sendFile(res, filePath, contentType, method = "GET") {
  const stream = fs.createReadStream(filePath);
  stream.on("error", (error) => {
    sendJson(res, 500, { error: `Failed to read ${path.basename(filePath)}: ${error.message}` });
  });
  res.writeHead(200, { "Content-Type": contentType });
  if (method === "HEAD") {
    stream.destroy();
    res.end();
    return;
  }
  stream.pipe(res);
}

async function pathExists(filePath) {
  try {
    await fs.promises.access(filePath, fs.constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

async function ensureDir(dirPath) {
  await fs.promises.mkdir(dirPath, { recursive: true });
}

async function readJsonFile(filePath, fallback) {
  try {
    const raw = await fs.promises.readFile(filePath, "utf8");
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

async function writeJsonFile(filePath, payload) {
  await ensureDir(path.dirname(filePath));
  await fs.promises.writeFile(filePath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

async function readArchiveManifest() {
  const manifest = await readJsonFile(archiveManifestPath, { version: 1, archives: [] });
  if (!manifest || typeof manifest !== "object" || !Array.isArray(manifest.archives)) {
    return { version: 1, archives: [] };
  }
  return manifest;
}

async function writeArchiveManifest(manifest) {
  await writeJsonFile(archiveManifestPath, manifest);
}

async function readAssetManifest() {
  const manifest = await readJsonFile(assetManifestPath, { version: 1, assets: [] });
  if (!manifest || typeof manifest !== "object" || !Array.isArray(manifest.assets)) {
    return { version: 1, assets: [] };
  }
  return manifest;
}

async function writeAssetManifest(manifest) {
  await writeJsonFile(assetManifestPath, manifest);
}

async function hashFile(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha1");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolve(hash.digest("hex")));
  });
}

function execFileAsync(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    execFile(command, args, options, (error, stdout, stderr) => {
      if (error) {
        reject(new Error(stderr || stdout || error.message));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

async function discoverArchives() {
  if (!(await pathExists(chatsDir))) {
    return [];
  }

  const entries = await fs.promises.readdir(chatsDir, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".ndjson"))
    .map((entry) => ({
      archive_id: entry.name.replace(/\.ndjson$/i, ""),
      label: entry.name,
      path: path.join(chatsDir, entry.name),
    }))
    .sort((a, b) => a.label.localeCompare(b.label));
}

function normalizeIndex(rawIndex) {
  const parsed = Number.parseInt(rawIndex || "1", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function normalizeConversationId(value) {
  return String(value || "").trim();
}

function isConversationIdQuery(query) {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(query);
}

function normalizeAssetQuery(query) {
  const assetId = assetPointerId(query);
  return assetId || "";
}

function cleanupJobs() {
  const cutoff = Date.now() - JOB_TTL_MS;
  for (const [id, job] of jobs.entries()) {
    if (job.createdAt < cutoff) {
      jobs.delete(id);
    }
  }
  for (const [id, job] of importJobs.entries()) {
    if (job.createdAt < cutoff) {
      importJobs.delete(id);
    }
  }
}

function slugify(value) {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80) || "archive";
}

function extractedArchiveDir(zipPath) {
  const archiveBase = archiveStem(path.basename(zipPath));
  const digest = crypto.createHash("sha1").update(zipPath).digest("hex").slice(0, 8);
  return path.join(path.dirname(zipPath), ".extracted", `${slugify(archiveBase)}-${digest}`);
}

function archiveStem(filename) {
  const lower = filename.toLowerCase();
  for (const ext of ARCHIVE_EXTENSIONS.sort((a, b) => b.length - a.length)) {
    if (lower.endsWith(ext)) {
      return filename.slice(0, filename.length - ext.length);
    }
  }
  return filename.replace(/\.[^.]+$/, "");
}

function isSupportedArchiveFile(filename) {
  const lower = String(filename || "").toLowerCase();
  return ARCHIVE_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

function formatBytes(size) {
  if (!Number.isFinite(size) || size <= 0) {
    return "";
  }

  if (size >= 1024 * 1024) {
    return `${(size / (1024 * 1024)).toFixed(1)} MB`;
  }

  if (size >= 1024) {
    return `${Math.round(size / 1024)} KB`;
  }

  return `${size} B`;
}

function assetPointerId(value) {
  if (typeof value !== "string") {
    return "";
  }

  const tail = value.includes("://") ? value.split("://").pop() : value;
  const normalized = String(tail).trim();
  const directMatch = normalized.match(/^(file_[A-Za-z0-9]+|file-[A-Za-z0-9]+)(?:[-/.?#].*)?$/);
  if (directMatch) {
    return directMatch[1];
  }

  const pageMatch = normalized.match(/^([0-9a-f]+#(?:file_[A-Za-z0-9]+|file-[A-Za-z0-9]+)#p_\d+\.[A-Za-z0-9]+)(?:-p_\d+\.[A-Za-z0-9]+)?$/i);
  if (pageMatch) {
    return pageMatch[1];
  }

  return "";
}

function mediaFallbackLabel(part, resolvedAsset) {
  const assetId = assetPointerId(part?.asset_pointer);
  const details = [];
  if (Number.isFinite(part?.width) && Number.isFinite(part?.height)) {
    details.push(`${part.width}x${part.height}`);
  }
  const sizeLabel = formatBytes(part?.size_bytes);
  if (sizeLabel) {
    details.push(sizeLabel);
  }
  const suffix = details.length ? ` (${details.join(", ")})` : "";

  if (resolvedAsset?.kind === "image" || part?.content_type === "image_asset_pointer") {
    return `Image ${assetId || "[unknown]"} referenced here is not included in your export${suffix}`;
  }

  if (resolvedAsset?.kind === "audio") {
    return `Audio ${assetId || "[unknown]"} referenced here is not included in your export${suffix}`;
  }

  if (resolvedAsset?.kind === "document") {
    return `Document ${assetId || "[unknown]"} referenced here is not included in your export${suffix}`;
  }

  return `Attachment ${assetId || "[unknown]"} referenced here is not included in your export${suffix}`;
}

function detectAssetKind(part, resolvedAsset) {
  if (resolvedAsset?.kind) {
    return resolvedAsset.kind;
  }

  if (part?.content_type === "image_asset_pointer") {
    return "image";
  }

  const filename = typeof resolvedAsset?.filename === "string" ? resolvedAsset.filename.toLowerCase() : "";
  if (/\.(wav|mp3|m4a|aac|ogg|flac|webm)$/i.test(filename)) {
    return "audio";
  }
  if (/\.pdf$/i.test(filename)) {
    return "document";
  }

  return "attachment";
}

function mimeTypeForExt(ext) {
  switch (ext.toLowerCase()) {
    case ".png": return "image/png";
    case ".jpg":
    case ".jpeg": return "image/jpeg";
    case ".gif": return "image/gif";
    case ".webp": return "image/webp";
    case ".avif": return "image/avif";
    case ".bmp": return "image/bmp";
    case ".svg": return "image/svg+xml";
    case ".wav": return "audio/wav";
    case ".mp3": return "audio/mpeg";
    case ".m4a": return "audio/mp4";
    case ".aac": return "audio/aac";
    case ".ogg": return "audio/ogg";
    case ".flac": return "audio/flac";
    case ".webm": return "audio/webm";
    case ".pdf": return "application/pdf";
    default: return "application/octet-stream";
  }
}

function assetRouteSegment(kind) {
  if (kind === "image") return "images";
  if (kind === "audio") return "audio";
  if (kind === "document") return "documents";
  return kind;
}

function classifyAssetFile(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  if (IMAGE_EXTENSIONS.has(ext)) {
    return "image";
  }
  if (AUDIO_EXTENSIONS.has(ext)) {
    return "audio";
  }
  if (DOCUMENT_EXTENSIONS.has(ext)) {
    return "document";
  }
  return "";
}

async function discoverAssetFiles(dirPath, kind) {
  if (!(await pathExists(dirPath))) {
    return [];
  }

  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  return entries
    .filter((entry) => entry.isFile())
    .map((entry) => {
      const assetIdMatch = entry.name.match(/^(file[-_][A-Za-z0-9]+)(?:[-.].*)?$/);
      if (!assetIdMatch) {
        return null;
      }

      const filePath = path.join(dirPath, entry.name);
      return {
        assetId: assetIdMatch[1],
        kind,
        filename: entry.name,
        filePath,
        mimeType: mimeTypeForExt(path.extname(entry.name)),
        url: `/assets/${assetRouteSegment(kind)}/${encodeURIComponent(entry.name)}`,
      };
    })
    .filter(Boolean);
}

async function seedManifestIndexFromDisk(manifestByKey) {
  const diskAssets = [
    ...(await discoverAssetFiles(imageAssetsDir, "image")),
    ...(await discoverAssetFiles(audioAssetsDir, "audio")),
    ...(await discoverAssetFiles(documentAssetsDir, "document")),
  ];

  for (const asset of diskAssets) {
    if (!asset || !asset.assetId || manifestByKey.has(asset.assetId)) {
      continue;
    }
    manifestByKey.set(asset.assetId, {
      asset_uuid: "",
      asset_key: asset.assetId,
      asset_id: asset.assetId.startsWith("file") ? asset.assetId : "",
      kind: asset.kind,
      source_filename: asset.filename,
      stored_filename: asset.filename,
      stored_path: asset.filePath,
      mime_type: asset.mimeType,
      content_sha1: "",
      sources: [],
      legacy: true,
    });
  }
}

async function* walkFiles(dirPath) {
  if (!(await pathExists(dirPath))) {
    return;
  }

  const entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      yield* walkFiles(fullPath);
      continue;
    }
    if (entry.isFile() || entry.isSymbolicLink()) {
      yield fullPath;
    }
  }
}

async function readExistingAssetBasenames() {
  const imageNames = new Set();
  const audioNames = new Set();
  const documentNames = new Set();
  const imageKeys = new Set();
  const audioKeys = new Set();
  const documentKeys = new Set();

  if (await pathExists(imageAssetsDir)) {
    const entries = await fs.promises.readdir(imageAssetsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile()) {
        imageNames.add(entry.name);
        const assetKey = assetPointerId(entry.name);
        if (assetKey) {
          imageKeys.add(assetKey);
        }
      }
    }
  }

  if (await pathExists(audioAssetsDir)) {
    const entries = await fs.promises.readdir(audioAssetsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile()) {
        audioNames.add(entry.name);
        const assetKey = assetPointerId(entry.name);
        if (assetKey) {
          audioKeys.add(assetKey);
        }
      }
    }
  }

  if (await pathExists(documentAssetsDir)) {
    const entries = await fs.promises.readdir(documentAssetsDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile()) {
        documentNames.add(entry.name);
        const assetKey = assetPointerId(entry.name);
        if (assetKey) {
          documentKeys.add(assetKey);
        }
      }
    }
  }

  const manifest = await readAssetManifest();
  for (const asset of manifest.assets) {
    if (!asset || typeof asset !== "object") {
      continue;
    }
    if (asset.kind === "image" && asset.asset_key) imageKeys.add(asset.asset_key);
    if (asset.kind === "audio" && asset.asset_key) audioKeys.add(asset.asset_key);
    if (asset.kind === "document" && asset.asset_key) documentKeys.add(asset.asset_key);
  }

  return { imageNames, audioNames, documentNames, imageKeys, audioKeys, documentKeys };
}

function defaultImportRoots() {
  if (process.env.IMPORT_ROOTS) {
    return process.env.IMPORT_ROOTS
      .split(",")
      .map((value) => value.trim())
      .filter(Boolean)
      .map((value) => path.resolve(value));
  }

  return [path.resolve(rootDir, "..", "imports")];
}

async function archiveCandidateInfo(dirPath, existingConversationIds = null, existingAssets = null) {
  const conversationsPath = path.join(dirPath, "conversations.json");
  if (!(await pathExists(conversationsPath))) {
    return null;
  }

  try {
    const stats = await fs.promises.stat(conversationsPath);
    const raw = await fs.promises.readFile(conversationsPath, "utf8");
    const parsed = JSON.parse(raw);
    const conversations = Array.isArray(parsed) ? parsed : [];
    const archiveFingerprint = sha1(raw).slice(0, 12);
    let alreadyIngestedCount = 0;
    if (existingConversationIds) {
      for (const conversation of conversations) {
        const id = conversationIdentity(conversation);
        if (id && existingConversationIds.has(id)) {
          alreadyIngestedCount += 1;
        }
      }
    }
    let imageCount = 0;
    let audioCount = 0;
    let documentCount = 0;
    let newImageCount = 0;
    let newAudioCount = 0;
    let newDocumentCount = 0;
    let existingImageCount = 0;
    let existingAudioCount = 0;
    let existingDocumentCount = 0;
    for await (const filePath of walkFiles(dirPath)) {
      const kind = classifyAssetFile(filePath);
      const basename = path.basename(filePath);
      const assetKey = assetPointerId(basename);
      if (kind === "image") {
        imageCount += 1;
        if ((assetKey && existingAssets?.imageKeys?.has(assetKey)) || existingAssets?.imageNames?.has(basename)) {
          existingImageCount += 1;
        } else {
          newImageCount += 1;
        }
      }
      if (kind === "audio") {
        audioCount += 1;
        if ((assetKey && existingAssets?.audioKeys?.has(assetKey)) || existingAssets?.audioNames?.has(basename)) {
          existingAudioCount += 1;
        } else {
          newAudioCount += 1;
        }
      }
      if (kind === "document") {
        documentCount += 1;
        if ((assetKey && existingAssets?.documentKeys?.has(assetKey)) || existingAssets?.documentNames?.has(basename)) {
          existingDocumentCount += 1;
        } else {
          newDocumentCount += 1;
        }
      }
    }

    return {
      path: dirPath,
      label: path.basename(dirPath),
      archive_fingerprint: archiveFingerprint,
      conversation_count: conversations.length,
      new_conversation_count: Math.max(0, conversations.length - alreadyIngestedCount),
      already_ingested_count: alreadyIngestedCount,
      conversations_size_bytes: stats.size,
      image_count: imageCount,
      new_image_count: newImageCount,
      already_imported_image_count: existingImageCount,
      audio_count: audioCount,
      new_audio_count: newAudioCount,
      already_imported_audio_count: existingAudioCount,
      document_count: documentCount,
      new_document_count: newDocumentCount,
      already_imported_document_count: existingDocumentCount,
    };
  } catch (error) {
    return {
      path: dirPath,
      label: path.basename(dirPath),
      error: error.message,
      archive_fingerprint: "",
      conversation_count: 0,
      new_conversation_count: 0,
      already_ingested_count: 0,
      image_count: 0,
      new_image_count: 0,
      already_imported_image_count: 0,
      audio_count: 0,
      new_audio_count: 0,
      already_imported_audio_count: 0,
      document_count: 0,
      new_document_count: 0,
      already_imported_document_count: 0,
    };
  }
}

async function findConversationContainer(rootDir) {
  if (await pathExists(path.join(rootDir, "conversations.json"))) {
    return rootDir;
  }

  for await (const filePath of walkFiles(rootDir)) {
    if (path.basename(filePath) === "conversations.json") {
      return path.dirname(filePath);
    }
  }

  return rootDir;
}

async function ensureExtractedArchive(archivePath) {
  const targetDir = extractedArchiveDir(archivePath);
  const markerPath = path.join(targetDir, ".extracted-from-zip");
  const archiveStats = await fs.promises.stat(archivePath);
  let shouldExtract = true;

  if (await pathExists(markerPath)) {
    try {
      const markerRaw = await fs.promises.readFile(markerPath, "utf8");
      const marker = JSON.parse(markerRaw);
      if (
        marker &&
        marker.source_path === archivePath &&
        marker.source_mtime_ms === archiveStats.mtimeMs &&
        await pathExists(await findConversationContainer(targetDir).then((dir) => path.join(dir, "conversations.json")))
      ) {
        shouldExtract = false;
      }
    } catch {
      shouldExtract = true;
    }
  }

  if (shouldExtract) {
    await fs.promises.rm(targetDir, { recursive: true, force: true });
    await ensureDir(targetDir);
    const lower = archivePath.toLowerCase();
    if (lower.endsWith(".zip")) {
      try {
        await execFileAsync("ditto", ["-x", "-k", archivePath, targetDir]);
      } catch (dittoError) {
        try {
          await execFileAsync("unzip", ["-oq", archivePath, "-d", targetDir]);
        } catch (unzipError) {
          throw new Error(`${dittoError.message}\n${unzipError.message}`);
        }
      }
    } else {
      await execFileAsync("bsdtar", ["-xf", archivePath, "-C", targetDir]);
    }
    await fs.promises.writeFile(markerPath, JSON.stringify({
      source_path: archivePath,
      source_mtime_ms: archiveStats.mtimeMs,
      extracted_at: new Date().toISOString(),
    }, null, 2));
  }

  return findConversationContainer(targetDir);
}

async function discoverImportCandidates() {
  const existingConversationIds = await readExistingConversationIds();
  const existingAssets = await readExistingAssetBasenames();
  const seen = new Set();
  const candidates = [];

  for (const root of defaultImportRoots()) {
    if (!(await pathExists(root))) {
      continue;
    }

    const entries = await fs.promises.readdir(root, { withFileTypes: true });
    for (const entry of entries) {
      let dirPath = "";
      let label = entry.name;

      if (entry.isDirectory()) {
        dirPath = path.join(root, entry.name);
      } else if (entry.isFile() && isSupportedArchiveFile(entry.name)) {
        try {
          dirPath = await ensureExtractedArchive(path.join(root, entry.name));
        } catch (error) {
          candidates.push({
            path: path.join(root, entry.name),
            label,
            error: `Failed to extract zip export: ${error.message}`,
            conversation_count: 0,
            new_conversation_count: 0,
            already_ingested_count: 0,
            image_count: 0,
            new_image_count: 0,
            already_imported_image_count: 0,
            audio_count: 0,
            new_audio_count: 0,
            already_imported_audio_count: 0,
            document_count: 0,
            new_document_count: 0,
            already_imported_document_count: 0,
          });
          continue;
        }
      } else {
        continue;
      }

      let realPath;
      try {
        realPath = await fs.promises.realpath(dirPath);
      } catch {
        realPath = dirPath;
      }
      if (seen.has(realPath)) {
        continue;
      }

      const info = await archiveCandidateInfo(dirPath, existingConversationIds, existingAssets);
      if (!info) {
        continue;
      }

      seen.add(realPath);
      info.label = label;
      info.source_path = entry.isFile() ? path.join(root, entry.name) : dirPath;
      info.extracted_path = dirPath;
      candidates.push(info);
    }
  }

  return candidates.sort((a, b) => a.label.localeCompare(b.label));
}

async function readExistingConversationIds() {
  const ids = new Set();
  const archives = await discoverArchives();

  for (const archive of archives) {
    const lines = readline.createInterface({
      input: fs.createReadStream(archive.path, { encoding: "utf8" }),
      crlfDelay: Infinity,
    });

    for await (const line of lines) {
      if (!line) {
        continue;
      }

      try {
        const chat = JSON.parse(line);
        const id = conversationIdentity(chat);
        if (id) {
          ids.add(id);
        }
      } catch {
        continue;
      }
    }
  }

  return ids;
}

function countConversationMessages(conversation) {
  const mapping = conversation && typeof conversation === "object" ? conversation.mapping : null;
  if (!mapping || typeof mapping !== "object") {
    return 0;
  }

  let count = 0;
  for (const node of Object.values(mapping)) {
    if (node && node.message) {
      count += 1;
    }
  }
  return count;
}

function storedAssetFilename(assetKey, originalName, contentHash) {
  const ext = path.extname(originalName).toLowerCase();
  const safeKey = String(assetKey || contentHash || path.basename(originalName, ext))
    .replace(/[^A-Za-z0-9._-]+/g, "_")
    .slice(0, 140) || "asset";
  return `${safeKey}${ext}`;
}

async function copyArchiveAssets(archivePath, archiveRecord, onStage = null) {
  await ensureDir(imageAssetsDir);
  await ensureDir(audioAssetsDir);
  await ensureDir(documentAssetsDir);
  const manifest = await readAssetManifest();
  const manifestByKey = new Map();
  for (const asset of manifest.assets) {
    if (asset && typeof asset === "object" && asset.asset_key) {
      manifestByKey.set(asset.asset_key, asset);
    }
  }
  await seedManifestIndexFromDisk(manifestByKey);

  let copiedImages = 0;
  let copiedAudio = 0;
  let copiedDocuments = 0;
  let skippedImages = 0;
  let skippedAudio = 0;
  let skippedDocuments = 0;

  if (onStage) {
    onStage({
      stage: "copying-assets",
      detail: "Copying assets into the canonical store",
    });
  }

  for await (const filePath of walkFiles(archivePath)) {
    const kind = classifyAssetFile(filePath);
    if (!kind) {
      continue;
    }

    const basename = path.basename(filePath);
    const assetKey = assetPointerId(basename);
    const contentHash = !assetKey ? await hashFile(filePath) : "";
    const canonicalKey = assetKey || contentHash;
    if (!canonicalKey) {
      continue;
    }

    const existingRecord = manifestByKey.get(canonicalKey) || null;
    if (existingRecord) {
      const recordedPath = existingRecord.stored_path
        || (existingRecord.stored_filename
          ? path.join(
            existingRecord.kind === "image" ? imageAssetsDir : existingRecord.kind === "audio" ? audioAssetsDir : documentAssetsDir,
            existingRecord.stored_filename,
          )
          : "");
      const recordedExists = recordedPath ? await pathExists(recordedPath) : false;
      if (!recordedExists) {
        manifestByKey.delete(canonicalKey);
        manifest.assets = manifest.assets.filter((asset) => asset && asset.asset_key !== canonicalKey);
      } else {
        if (!Array.isArray(existingRecord.sources)) {
          existingRecord.sources = [];
        }
        const alreadyRecorded = existingRecord.sources.some((source) => source && source.source_path === filePath);
        if (!alreadyRecorded) {
          existingRecord.sources.push({
            archive_id: archiveRecord.archive_id,
            archive_label: archiveRecord.label,
            source_path: filePath,
            imported_at: new Date().toISOString(),
          });
        }
        if (existingRecord.legacy && !manifest.assets.some((asset) => asset && asset.asset_key === canonicalKey)) {
          manifest.assets.push({
            ...existingRecord,
            legacy: false,
          });
        }
        if (kind === "image") skippedImages += 1;
        if (kind === "audio") skippedAudio += 1;
        if (kind === "document") skippedDocuments += 1;
        continue;
      }
    }

    const destDir = kind === "image"
      ? imageAssetsDir
      : kind === "audio"
        ? audioAssetsDir
        : documentAssetsDir;
    let destFilename = storedAssetFilename(assetKey, basename, contentHash);
    let destPath = path.join(destDir, destFilename);
    const existingEntry = await fs.promises.lstat(destPath).catch(() => null);
    if (existingEntry && existingEntry.isSymbolicLink()) {
      await fs.promises.unlink(destPath);
    }

    try {
      await fs.promises.copyFile(filePath, destPath);
      const assetRecord = {
        asset_uuid: crypto.randomUUID(),
        asset_key: canonicalKey,
        asset_id: assetKey || "",
        kind,
        source_filename: basename,
        stored_filename: destFilename,
        stored_path: destPath,
        mime_type: mimeTypeForExt(path.extname(basename)),
        content_sha1: contentHash || await hashFile(destPath),
        sources: [{
          archive_id: archiveRecord.archive_id,
          archive_label: archiveRecord.label,
          source_path: filePath,
          imported_at: new Date().toISOString(),
        }],
      };
      manifest.assets.push(assetRecord);
      manifestByKey.set(canonicalKey, assetRecord);
      if (kind === "image") copiedImages += 1;
      if (kind === "audio") copiedAudio += 1;
      if (kind === "document") copiedDocuments += 1;
    } catch (error) {
      if (error && error.code === "EEXIST") {
        if (kind === "image") skippedImages += 1;
        if (kind === "audio") skippedAudio += 1;
        if (kind === "document") skippedDocuments += 1;
        continue;
      }
      throw error;
    }
  }

  await writeAssetManifest(manifest);

  return {
    copied_images: copiedImages,
    copied_audio: copiedAudio,
    copied_documents: copiedDocuments,
    skipped_images: skippedImages,
    skipped_audio: skippedAudio,
    skipped_documents: skippedDocuments,
  };
}

async function importArchiveDirectory(archiveInfo, existingConversationIds, onStage = null) {
  const archivePath = archiveInfo.path;
  const sourcePath = archiveInfo.source_path || archivePath;
  const sourceLabel = archiveInfo.label || path.basename(archivePath);
  const conversationsPath = path.join(archivePath, "conversations.json");
  if (onStage) {
    onStage({
      stage: "reading-conversations",
      detail: "Reading conversations.json",
    });
  }
  const raw = await fs.promises.readFile(conversationsPath, "utf8");
  const parsed = JSON.parse(raw);
  const conversations = Array.isArray(parsed) ? parsed : [];
  const archiveFingerprint = sha1(raw).slice(0, 12);
  const archiveId = `archive-${archiveFingerprint}`;
  const newConversations = [];
  let totalMessageCount = 0;
  let importedMessageCount = 0;

  if (onStage) {
    onStage({
      stage: "matching-conversation-ids",
      detail: "Matching conversation ids against the current corpus",
      conversation_count: conversations.length,
    });
  }
  for (const conversation of conversations) {
    const messageCount = countConversationMessages(conversation);
    totalMessageCount += messageCount;
    const id = conversationIdentity(conversation);
    if (!id || existingConversationIds.has(id)) {
      continue;
    }
    existingConversationIds.add(id);
    newConversations.push(conversation);
    importedMessageCount += messageCount;
  }

  await ensureDir(chatsDir);
  const archiveLabel = path.basename(archivePath);
  const outputName = `import-${slugify(archiveLabel)}-${archiveFingerprint}.ndjson`;
  const outputPath = path.join(chatsDir, outputName);

  if (newConversations.length > 0) {
    if (onStage) {
      onStage({
        stage: "writing-ndjson",
        detail: "Writing imported conversations into canonical NDJSON",
        imported_conversations: newConversations.length,
        imported_message_count: importedMessageCount,
      });
    }
    const payload = `${newConversations.map((conversation) => JSON.stringify(conversation)).join("\n")}\n`;
    await fs.promises.appendFile(outputPath, payload, "utf8");
  }

  const archiveManifest = await readArchiveManifest();
  const importedAt = new Date().toISOString();
  const archiveRecord = {
    archive_uuid: crypto.randomUUID(),
    archive_id: archiveId,
    archive_fingerprint: archiveFingerprint,
    label: sourceLabel,
    source_path: sourcePath,
    extracted_path: archivePath,
    conversations_path: conversationsPath,
    output_archive: outputName,
    imported_at: importedAt,
    total_conversations: conversations.length,
    imported_conversations: newConversations.length,
    total_message_count: totalMessageCount,
    imported_message_count: importedMessageCount,
  };
  const existingArchiveIndex = archiveManifest.archives.findIndex((entry) => entry && entry.archive_id === archiveId);
  if (existingArchiveIndex >= 0) {
    archiveManifest.archives[existingArchiveIndex] = {
      ...archiveManifest.archives[existingArchiveIndex],
      ...archiveRecord,
    };
  } else {
    archiveManifest.archives.push(archiveRecord);
  }
  await writeArchiveManifest(archiveManifest);

  const assetSummary = await copyArchiveAssets(archivePath, archiveRecord, onStage);
  assetIndexPromise = null;

  return {
    path: archivePath,
    label: sourceLabel,
    archive_id: archiveId,
    archive_fingerprint: archiveFingerprint,
    output_archive: outputName,
    total_conversations: conversations.length,
    imported_conversations: newConversations.length,
    skipped_conversations: conversations.length - newConversations.length,
    total_message_count: totalMessageCount,
    imported_message_count: importedMessageCount,
    ...assetSummary,
  };
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }

  const text = Buffer.concat(chunks).toString("utf8").trim();
  if (!text) {
    return {};
  }

  return JSON.parse(text);
}

async function getAssetIndex() {
  if (!assetIndexPromise) {
    assetIndexPromise = (async () => {
      const manifest = await readAssetManifest();
      const [imageFiles, audioFiles, documentFiles] = await Promise.all([
        discoverAssetFiles(imageAssetsDir, "image"),
        discoverAssetFiles(audioAssetsDir, "audio"),
        discoverAssetFiles(documentAssetsDir, "document"),
      ]);

      const index = new Map();
      for (const asset of manifest.assets) {
        if (!asset || typeof asset !== "object" || !asset.asset_key || !asset.stored_filename || !asset.kind) {
          continue;
        }
        const dirPath = asset.kind === "image"
          ? imageAssetsDir
          : asset.kind === "audio"
            ? audioAssetsDir
            : documentAssetsDir;
        const filePath = path.join(dirPath, asset.stored_filename);
        if (!(await pathExists(filePath))) {
          continue;
        }
        if (!index.has(asset.asset_key)) {
          index.set(asset.asset_key, {
            assetId: asset.asset_key,
            kind: asset.kind,
            filename: asset.stored_filename,
            filePath,
            mimeType: asset.mime_type || mimeTypeForExt(path.extname(asset.stored_filename)),
            url: `/assets/${assetRouteSegment(asset.kind)}/${encodeURIComponent(asset.stored_filename)}`,
          });
        }
      }
      for (const asset of [...imageFiles, ...audioFiles, ...documentFiles]) {
        if (!index.has(asset.assetId)) {
          index.set(asset.assetId, asset);
        }
      }
      return index;
    })();
  }

  return assetIndexPromise;
}

function serializeMediaAttachment(part, resolvedAsset) {
  const assetId = assetPointerId(part?.asset_pointer);
  if (!resolvedAsset && !assetId) {
    return null;
  }

  return {
    kind: detectAssetKind(part, resolvedAsset),
    url: resolvedAsset?.url || "",
    asset_id: resolvedAsset?.assetId || assetId,
    filename: resolvedAsset?.filename || "",
    mime_type: resolvedAsset?.mimeType || "",
    missing: !resolvedAsset,
    width: Number.isFinite(part?.width) ? part.width : null,
    height: Number.isFinite(part?.height) ? part.height : null,
    size_bytes: Number.isFinite(part?.size_bytes) ? part.size_bytes : null,
  };
}

async function contentData(content, assetIndex) {
  const textParts = [];
  const attachments = [];

  if (!content || typeof content !== "object") {
    return { text: "", attachments };
  }

  if (Array.isArray(content.parts)) {
    for (const part of content.parts) {
      if (typeof part === "string") {
        textParts.push(part);
        continue;
      }

      if (part && typeof part === "object" && typeof part.text === "string") {
        textParts.push(part.text);
        continue;
      }

      if (part && typeof part === "object") {
        const assetId = assetPointerId(part.asset_pointer);
        const resolvedAsset = assetId ? assetIndex.get(assetId) || null : null;
        const mediaAttachment = serializeMediaAttachment(part, resolvedAsset);
        if (mediaAttachment) {
          attachments.push(mediaAttachment);
        } else if (!assetId) {
          textParts.push(mediaFallbackLabel(part, resolvedAsset));
        }
        continue;
      }

      textParts.push(JSON.stringify(part));
    }

    return { text: textParts.join("\n"), attachments };
  }

  if (typeof content.content === "string") {
    return { text: content.content, attachments };
  }

  if (Array.isArray(content.thoughts)) {
    return {
      text: content.thoughts
        .map((thought) => {
          if (thought && typeof thought === "object") {
            return thought.summary || thought.content || JSON.stringify(thought);
          }
          return String(thought);
        })
        .join("\n\n"),
      attachments,
    };
  }

  return { text: "", attachments };
}

async function messageData(message, assetIndex) {
  if (!message || typeof message !== "object") {
    return { text: "", attachments: [] };
  }
  return contentData(message.content, assetIndex);
}

async function assistantMessages(chat, assetIndex) {
  const mapping = chat && typeof chat === "object" ? chat.mapping : null;
  if (!mapping || typeof mapping !== "object") {
    return [];
  }

  const assistantNodes = Object.values(mapping)
    .filter((node) => node && node.message && node.message.author && node.message.author.role === "assistant");

  const messages = await Promise.all(assistantNodes.map(async (node) => {
    const message = await messageData(node.message, assetIndex);
    return {
      node_id: node.id || "",
      body: message.text,
      attachments: message.attachments,
      create_time: node.message.create_time ?? Number.MAX_SAFE_INTEGER,
    };
  }));

  return messages.filter((message) => message.body).sort((a, b) => a.create_time - b.create_time);
}

async function findAssistantMatches(chat, query, assetIndex) {
  const loweredQuery = query.toLowerCase();
  const messages = await assistantMessages(chat, assetIndex);
  return messages.filter((message) => message.body.toLowerCase().includes(loweredQuery));
}

function conversationPathToNode(chat, nodeId) {
  const mapping = chat && typeof chat === "object" ? chat.mapping : null;
  if (!mapping || typeof mapping !== "object") {
    return [];
  }

  const pathNodes = [];
  const seen = new Set();
  let currentId = nodeId;

  while (currentId && !seen.has(currentId)) {
    seen.add(currentId);
    const node = mapping[currentId];
    if (!node) {
      break;
    }
    pathNodes.unshift(node);
    currentId = node.parent || null;
  }

  return pathNodes;
}

function extendPathWithActiveReply(chat, pathNodes, anchorNodeId) {
  const mapping = chat && typeof chat === "object" ? chat.mapping : null;
  const currentNodeId = conversationNodeId(chat);
  if (!mapping || !currentNodeId || !anchorNodeId) {
    return pathNodes;
  }

  const activePath = conversationPathToNode(chat, currentNodeId);
  if (!activePath.length) {
    return pathNodes;
  }

  const anchorIndex = activePath.findIndex((node) => node && node.id === anchorNodeId);
  if (anchorIndex === -1) {
    return pathNodes;
  }

  const extended = [...pathNodes];
  let sawVisibleAssistant = false;

  for (let index = anchorIndex + 1; index < activePath.length; index += 1) {
    const node = activePath[index];
    if (!node || !node.message) {
      continue;
    }

    const role = node.message.author && node.message.author.role ? node.message.author.role : "";
    if (role === "user" && sawVisibleAssistant) {
      break;
    }

    extended.push(node);

    if (role === "assistant") {
      const content = node.message.content || {};
      const hasVisibleText = typeof content.content === "string"
        || (Array.isArray(content.parts) && content.parts.length > 0)
        || (Array.isArray(content.thoughts) && content.thoughts.length > 0);
      if (hasVisibleText) {
        sawVisibleAssistant = true;
      }
    }
  }

  return extended;
}

async function buildTranscript(chat, nodeId, assetIndex, options = {}) {
  const mapping = chat && typeof chat === "object" ? chat.mapping : null;
  if (!mapping || typeof mapping !== "object") {
    return [];
  }

  let pathNodes = conversationPathToNode(chat, nodeId);
  if (options.includeForwardReply) {
    pathNodes = extendPathWithActiveReply(chat, pathNodes, nodeId);
  }

  const transcript = await Promise.all(pathNodes
    .filter((node) => node && node.message)
    .map(async (node) => {
      const message = await messageData(node.message, assetIndex);
      return {
        node_id: node.id || "",
        role: node.message.author && node.message.author.role ? node.message.author.role : "unknown",
        body: message.text,
        attachments: message.attachments,
        create_time: node.message.create_time ?? null,
      };
    }));

  return transcript.filter((message) => message.body || (Array.isArray(message.attachments) && message.attachments.length > 0));
}

async function buildSingleMessageTranscript(chat, nodeId, assetIndex) {
  const mapping = chat && typeof chat === "object" ? chat.mapping : null;
  if (!mapping || typeof mapping !== "object" || !nodeId) {
    return [];
  }

  const node = mapping[nodeId];
  if (!node || !node.message) {
    return [];
  }

  const pathNodes = conversationPathToNode(chat, nodeId);
  const targetRole = node.message.author && node.message.author.role ? node.message.author.role : "unknown";
  const nodesToRender = [];

  if (targetRole === "assistant" && pathNodes.length > 1) {
    for (let index = pathNodes.length - 2; index >= 0; index -= 1) {
      const candidate = pathNodes[index];
      if (!candidate || !candidate.message) {
        continue;
      }

      const candidateRole = candidate.message.author && candidate.message.author.role ? candidate.message.author.role : "";
      if (candidateRole !== "user") {
        continue;
      }

      nodesToRender.push(candidate);
      break;
    }
  }

  nodesToRender.push(node);

  const transcript = await Promise.all(nodesToRender.map(async (currentNode) => {
    const message = await messageData(currentNode.message, assetIndex);
    return {
      node_id: currentNode.id || "",
      role: currentNode.message.author && currentNode.message.author.role ? currentNode.message.author.role : "unknown",
      body: message.text,
      attachments: message.attachments,
      create_time: currentNode.message.create_time ?? null,
    };
  }));

  return transcript.filter((entry) => entry.body || (Array.isArray(entry.attachments) && entry.attachments.length > 0));
}

function conversationIdentity(chat) {
  const id = normalizeConversationId(chat?.id);
  const conversationId = normalizeConversationId(chat?.conversation_id);
  return id || conversationId;
}

function conversationNodeId(chat) {
  const currentNode = normalizeConversationId(chat?.current_node);
  if (currentNode) {
    return currentNode;
  }

  const mapping = chat && typeof chat === "object" ? chat.mapping : null;
  if (!mapping || typeof mapping !== "object") {
    return "";
  }

  const leaf = Object.values(mapping).find((node) => node && node.id && Array.isArray(node.children) && node.children.length === 0);
  return leaf?.id || "";
}

function messageReferencesAsset(message, assetId) {
  if (!message || typeof message !== "object" || !assetId) {
    return false;
  }

  const content = message.content;
  if (content && typeof content === "object" && Array.isArray(content.parts)) {
    for (const part of content.parts) {
      if (part && typeof part === "object") {
        if (assetPointerId(part.asset_pointer) === assetId) {
          return true;
        }
      }
    }
  }

  const attachments = message.metadata && Array.isArray(message.metadata.attachments) ? message.metadata.attachments : [];
  for (const attachment of attachments) {
    if (!attachment || typeof attachment !== "object") {
      continue;
    }
    if (normalizeAssetQuery(attachment.id) === assetId) {
      return true;
    }
    const name = typeof attachment.name === "string" ? attachment.name.toLowerCase() : "";
    const filename = typeof attachment.filename === "string" ? attachment.filename.toLowerCase() : "";
    const loweredAssetId = assetId.toLowerCase();
    if (name && (name === loweredAssetId || name.startsWith(`${loweredAssetId}-`) || name.includes(`#${loweredAssetId}#`))) {
      return true;
    }
    if (filename && (normalizeAssetQuery(filename) === assetId || filename === loweredAssetId)) {
      return true;
    }
  }

  return false;
}

function findAssetMessageNode(chat, assetId) {
  const mapping = chat && typeof chat === "object" ? chat.mapping : null;
  if (!mapping || typeof mapping !== "object" || !assetId) {
    return null;
  }

  const matches = Object.values(mapping)
    .filter((node) => node && node.message && messageReferencesAsset(node.message, assetId))
    .sort((a, b) => {
      const aTime = a?.message?.create_time ?? Number.MAX_SAFE_INTEGER;
      const bTime = b?.message?.create_time ?? Number.MAX_SAFE_INTEGER;
      return aTime - bTime;
    });

  return matches[0] || null;
}

function serializeJob(job) {
  return {
    id: job.id,
    query: job.query,
    index: job.index,
    mode: job.mode,
    state: job.state,
    error: job.error,
    total_bytes: job.totalBytes,
    processed_bytes: job.processedBytes,
    progress: job.totalBytes > 0 ? Math.min(job.processedBytes / job.totalBytes, 1) : 0,
    scanned_chats: job.scannedChats,
    matched_count: job.matchedCount,
    total: job.total,
    archive_count: job.archiveCount,
    archives: job.archives,
    navigation_groups: job.state === "complete" ? job.navigationGroups : [],
    result: job.state === "complete" ? job.result : null,
  };
}

function serializeImportJob(job) {
  return {
    id: job.id,
    state: job.state,
    error: job.error,
    stage: job.stage,
    total_archives: job.totalArchives,
    completed_archives: job.completedArchives,
    progress: job.totalArchives > 0 ? Math.min(job.completedArchives / job.totalArchives, 1) : 0,
    current_archive_label: job.currentArchiveLabel,
    archives: job.archives,
    summary: job.summary,
    results: job.state === "complete" ? job.results : [],
  };
}

function createImportJob(archiveInfos) {
  const job = {
    id: crypto.randomUUID(),
    state: "running",
    error: null,
    stage: "queued",
    totalArchives: archiveInfos.length,
    completedArchives: 0,
    currentArchiveLabel: "",
    archives: archiveInfos.map((info) => ({
      path: info.path,
      label: info.label || path.basename(info.path),
      source_path: info.source_path || info.path,
      state: "pending",
      stage: "pending",
      detail: "",
    })),
    summary: {
      imported_conversations: 0,
      imported_message_count: 0,
      copied_images: 0,
      copied_audio: 0,
      copied_documents: 0,
    },
    results: [],
    createdAt: Date.now(),
  };

  importJobs.set(job.id, job);
  runImportJob(job, archiveInfos).catch((error) => {
    job.state = "error";
    job.error = error.message;
  });
  return job;
}

async function runImportJob(job, archiveInfos) {
  job.stage = "initializing";
  const existingConversationIds = await readExistingConversationIds();

  for (let index = 0; index < archiveInfos.length; index += 1) {
    const archiveInfo = archiveInfos[index];
    const archiveState = job.archives[index];
    archiveState.state = "running";
    archiveState.stage = "starting";
    archiveState.detail = "Starting import";
    job.currentArchiveLabel = archiveState.label;
    job.stage = `processing-${index + 1}`;

    try {
      const result = await importArchiveDirectory(archiveInfo, existingConversationIds, (update) => {
        archiveState.stage = update.stage || archiveState.stage;
        archiveState.detail = update.detail || "";
        if (Number.isFinite(update.conversation_count)) {
          archiveState.conversation_count = update.conversation_count;
        }
        if (Number.isFinite(update.imported_conversations)) {
          archiveState.imported_conversations = update.imported_conversations;
        }
        if (Number.isFinite(update.imported_message_count)) {
          archiveState.imported_message_count = update.imported_message_count;
        }
      });

      archiveState.state = "complete";
      archiveState.stage = "complete";
      archiveState.detail = "Import complete";
      archiveState.result = result;
      job.results.push(result);
      job.summary.imported_conversations += Number(result.imported_conversations || 0);
      job.summary.imported_message_count += Number(result.imported_message_count || 0);
      job.summary.copied_images += Number(result.copied_images || 0);
      job.summary.copied_audio += Number(result.copied_audio || 0);
      job.summary.copied_documents += Number(result.copied_documents || 0);
    } catch (error) {
      archiveState.state = "error";
      archiveState.stage = "error";
      archiveState.detail = error.message;
      job.results.push({
        path: archiveInfo.path,
        label: archiveState.label,
        error: error.message,
      });
    }

    job.completedArchives += 1;
  }

  job.state = "complete";
  job.stage = "complete";
  job.currentArchiveLabel = "";
}

async function runSearch(job) {
  try {
    const archives = await discoverArchives();
    const assetIndex = await getAssetIndex();
    const conversationIdQuery = isConversationIdQuery(job.query) ? normalizeConversationId(job.query) : "";
    const assetQuery = normalizeAssetQuery(job.query);
    job.mode = conversationIdQuery ? "conversation" : assetQuery ? "asset" : "text";
    job.archiveCount = archives.length;
    job.archives = archives.map((archive) => ({ archive_id: archive.archive_id, label: archive.label }));

    if (archives.length === 0) {
      job.total = 0;
      job.state = "complete";
      return;
    }

    const stats = await Promise.all(archives.map((archive) => fs.promises.stat(archive.path)));
    job.totalBytes = stats.reduce((sum, stat) => sum + stat.size, 0);

    for (const archive of archives) {
      const stream = fs.createReadStream(archive.path, { encoding: "utf8" });
      stream.on("data", (chunk) => {
        job.processedBytes += Buffer.byteLength(chunk, "utf8");
      });
      stream.on("error", (error) => {
        job.state = "error";
        job.error = error.message;
      });

      const lines = readline.createInterface({ input: stream, crlfDelay: Infinity });
      for await (const line of lines) {
        if (!line) {
          continue;
        }

        job.scannedChats += 1;

        let chat;
        try {
          chat = JSON.parse(line);
        } catch (error) {
          job.state = "error";
          job.error = `Invalid NDJSON in ${archive.label} at chat ${job.scannedChats}: ${error.message}`;
          lines.close();
          stream.destroy();
          return;
        }

        if (conversationIdQuery) {
          const chatIdentity = conversationIdentity(chat);
          if (chatIdentity === conversationIdQuery) {
            const nodeId = conversationNodeId(chat);
            job.matchedCount = 1;
            job.total = 1;
            job.navigationGroups.push({
              archive_id: archive.archive_id,
              label: archive.label,
              title: chat.title || "Untitled",
              conversation_id: chatIdentity,
              start: 1,
              end: 1,
            });
            job.result = {
              title: chat.title || "Untitled",
              archive: {
                archive_id: archive.archive_id,
                label: archive.label,
                path: archive.path,
              },
              chat_id: chat.id || chat.conversation_id || "",
              conversation_id: chat.conversation_id || chat.id || "",
              node_id: nodeId,
              matched_body: "",
              transcript: await buildTranscript(chat, nodeId, assetIndex),
              navigation: {
                conversation_match_start: 1,
                conversation_match_end: 1,
              },
              view_mode: "conversation",
            };
            job.state = "complete";
            job.processedBytes = job.totalBytes;
            return;
          }

          continue;
        }

        if (assetQuery) {
          const node = findAssetMessageNode(chat, assetQuery);
          if (node) {
            job.matchedCount += 1;
            const matchIndex = job.matchedCount;
            job.navigationGroups.push({
              archive_id: archive.archive_id,
              label: archive.label,
              title: chat.title || "Untitled",
              conversation_id: chat.id || chat.conversation_id || "",
              start: matchIndex,
              end: matchIndex,
            });

            if (matchIndex === job.index) {
              const message = await messageData(node.message, assetIndex);
              job.result = {
                title: chat.title || "Untitled",
                archive: {
                  archive_id: archive.archive_id,
                  label: archive.label,
                  path: archive.path,
                },
                chat_id: chat.id || chat.conversation_id || "",
                conversation_id: chat.conversation_id || chat.id || "",
                node_id: node.id || "",
                matched_body: message.text,
                transcript: await buildTranscript(chat, node.id || "", assetIndex, { includeForwardReply: true }),
                navigation: {
                  conversation_match_start: matchIndex,
                  conversation_match_end: matchIndex,
                },
                view_mode: "asset",
                matched_asset_id: assetQuery,
              };
            }
          }

          continue;
        }

        const matches = (await findAssistantMatches(chat, job.query, assetIndex)).map((message) => ({
          nodeId: message.node_id,
          matchedBody: message.body,
          create_time: message.create_time,
        }));

        if (matches.length === 0) {
          continue;
        }

        const conversationMatchStart = job.matchedCount + 1;
        const conversationMatchEnd = job.matchedCount + matches.length;
        job.navigationGroups.push({
          archive_id: archive.archive_id,
          label: archive.label,
          title: chat.title || "Untitled",
          conversation_id: chat.id || chat.conversation_id || "",
          start: conversationMatchStart,
          end: conversationMatchEnd,
        });

        for (const match of matches) {
          job.matchedCount += 1;
          if (job.matchedCount === job.index) {
            job.result = {
              title: chat.title || "Untitled",
              archive: {
                archive_id: archive.archive_id,
                label: archive.label,
                path: archive.path,
              },
              chat_id: chat.id || chat.conversation_id || "",
              conversation_id: chat.conversation_id || "",
              node_id: match.nodeId,
              matched_body: match.matchedBody,
              transcript: await buildSingleMessageTranscript(chat, match.nodeId, assetIndex),
              navigation: {
                conversation_match_start: conversationMatchStart,
                conversation_match_end: conversationMatchEnd,
              },
            };
          }
        }
      }
    }

    job.total = job.matchedCount;
    if (job.totalBytes > 0) {
      job.processedBytes = job.totalBytes;
    }
    job.state = "complete";
  } catch (error) {
    job.state = "error";
    job.error = error.message;
  }
}

function createJob(query, index) {
  const job = {
    id: crypto.randomUUID(),
    query,
    index,
    mode: "text",
    state: "running",
    error: null,
    totalBytes: 0,
    processedBytes: 0,
    scannedChats: 0,
    matchedCount: 0,
    total: null,
    result: null,
    archiveCount: 0,
    archives: [],
    navigationGroups: [],
    createdAt: Date.now(),
  };

  jobs.set(job.id, job);
  runSearch(job).catch((error) => {
    job.state = "error";
    job.error = error.message;
  });
  return job;
}

async function handleSearchStart(res, url) {
  const query = (url.searchParams.get("q") || "").trim();
  const index = normalizeIndex(url.searchParams.get("index"));

  if (!query) {
    sendJson(res, 400, { error: "Missing search query." });
    return;
  }

  if (!(await pathExists(chatsDir))) {
    sendJson(res, 500, { error: `Missing chats directory: ${chatsDir}` });
    return;
  }

  cleanupJobs();
  const job = createJob(query, index);
  sendJson(res, 200, { id: job.id });
}

function handleSearchStatus(res, url) {
  const jobId = url.searchParams.get("id") || url.searchParams.get("job_id") || "";
  const job = jobs.get(jobId);
  if (!job) {
    sendJson(res, 404, { error: "Search job not found." });
    return;
  }
  sendJson(res, 200, serializeJob(job));
}

async function handleSystemStatus(res) {
  const archives = await discoverArchives();
  const assetIndex = await getAssetIndex();
  const importRoots = defaultImportRoots();
  let imageCount = 0;
  let audioCount = 0;
  let documentCount = 0;
  for (const asset of assetIndex.values()) {
    if (asset.kind === "image") imageCount += 1;
    if (asset.kind === "audio") audioCount += 1;
    if (asset.kind === "document") documentCount += 1;
  }
  sendJson(res, 200, {
    chats_dir: chatsDir,
    archive_count: archives.length,
    assets_dir: assetsDir,
    import_roots: importRoots,
    image_asset_count: imageCount,
    audio_asset_count: audioCount,
    document_asset_count: documentCount,
    archives: archives.map((archive) => ({ archive_id: archive.archive_id, label: archive.label })),
  });
}

async function handleImportDiscover(res) {
  const candidates = await discoverImportCandidates();
  sendJson(res, 200, { candidates });
}

async function handleImportStart(req, res) {
  const body = await readJsonBody(req);
  const requestedPaths = Array.isArray(body.archive_paths) ? body.archive_paths.map((value) => String(value || "")).filter(Boolean) : [];
  const candidates = await discoverImportCandidates();
  const candidateMap = new Map(candidates.map((candidate) => [candidate.path, candidate]));
  const selectedCandidates = requestedPaths.length > 0
    ? requestedPaths.map((archivePath) => candidateMap.get(archivePath)).filter(Boolean)
    : candidates;

  if (selectedCandidates.length === 0) {
    sendJson(res, 400, { error: "No importable archive paths selected." });
    return;
  }

  cleanupJobs();
  const job = createImportJob(selectedCandidates);
  sendJson(res, 200, { id: job.id });
}

function handleImportStatus(res, url) {
  const jobId = url.searchParams.get("id") || url.searchParams.get("job_id") || "";
  const job = importJobs.get(jobId);
  if (!job) {
    sendJson(res, 404, { error: "Import job not found." });
    return;
  }

  sendJson(res, 200, serializeImportJob(job));
}

async function handleAssetRequest(req, res, pathname) {
  const imagePrefix = "/assets/image/";
  const imagesPrefix = "/assets/images/";
  const audioPrefix = "/assets/audio/";
  const audiosPrefix = "/assets/audios/";
  const documentPrefix = "/assets/document/";
  const documentsPrefix = "/assets/documents/";
  let kind = "";
  let filename = "";

  if (pathname.startsWith(imagesPrefix)) {
    kind = "image";
    filename = decodeURIComponent(pathname.slice(imagesPrefix.length));
  } else if (pathname.startsWith(imagePrefix)) {
    kind = "image";
    filename = decodeURIComponent(pathname.slice(imagePrefix.length));
  } else if (pathname.startsWith(audiosPrefix)) {
    kind = "audio";
    filename = decodeURIComponent(pathname.slice(audiosPrefix.length));
  } else if (pathname.startsWith(audioPrefix)) {
    kind = "audio";
    filename = decodeURIComponent(pathname.slice(audioPrefix.length));
  } else if (pathname.startsWith(documentsPrefix)) {
    kind = "document";
    filename = decodeURIComponent(pathname.slice(documentsPrefix.length));
  } else if (pathname.startsWith(documentPrefix)) {
    kind = "document";
    filename = decodeURIComponent(pathname.slice(documentPrefix.length));
  } else {
    sendJson(res, 404, { error: "Asset not found." });
    return;
  }

  if (!filename || filename.includes("/") || filename.includes("\\")) {
    sendJson(res, 400, { error: "Invalid asset path." });
    return;
  }

  const baseDir = kind === "image" ? imageAssetsDir : kind === "audio" ? audioAssetsDir : documentAssetsDir;
  const filePath = path.join(baseDir, filename);
  if (!(await pathExists(filePath))) {
    sendJson(res, 404, { error: "Asset file not found." });
    return;
  }

  sendFile(res, filePath, mimeTypeForExt(path.extname(filename)), req.method);
}

async function createServer() {
  const indexPath = path.join(rootDir, "index.html");
  if (!(await pathExists(indexPath))) {
    throw new Error(`Missing UI file: ${indexPath}`);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, `http://${req.headers.host || `${host}:${port}`}`);

    if (req.method === "GET" && url.pathname === "/api/search/start") {
      await handleSearchStart(res, url);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/search/status") {
      handleSearchStatus(res, url);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/system/status") {
      await handleSystemStatus(res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/import/discover") {
      await handleImportDiscover(res);
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/import/start") {
      await handleImportStart(req, res);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/import/status") {
      handleImportStatus(res, url);
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && url.pathname.startsWith("/assets/")) {
      await handleAssetRequest(req, res, url.pathname);
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/") {
      sendFile(res, indexPath, "text/html; charset=utf-8", req.method);
      return;
    }

    sendJson(res, 404, { error: "Not found." });
  });

  server.listen(port, host, () => {
    process.stdout.write(`Listening on http://${host}:${port}\n`);
  });
}

createServer().catch((error) => {
  process.stderr.write(`${error.message}\n`);
  process.exit(1);
});
