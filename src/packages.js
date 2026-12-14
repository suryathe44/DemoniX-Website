"use strict";

const zlib = require("zlib");
const { generateId, generateToken, nowIso, sha256 } = require("./security");
const { getLicenseKeyPair } = require("./licensing");

// Minimal pure-Node ZIP builder (store/deflate with CRC32)
function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildZipBuffer(files) {
  const localChunks = [];
  const centralChunks = [];
  let offset = 0;

  for (const file of files) {
    const nameBuf = Buffer.from(file.name, "utf8");
    const rawBuf = Buffer.from(file.content, "utf8");
    const compBuf = zlib.deflateRawSync(rawBuf);
    const crc = crc32(rawBuf);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(0, 6);
    localHeader.writeUInt16LE(8, 8); // deflate
    localHeader.writeUInt16LE(0, 10);
    localHeader.writeUInt16LE(0, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compBuf.length, 18);
    localHeader.writeUInt32LE(rawBuf.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localChunks.push(localHeader, nameBuf, compBuf);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(0, 8);
    centralHeader.writeUInt16LE(8, 10);
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compBuf.length, 20);
    centralHeader.writeUInt32LE(rawBuf.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralChunks.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compBuf.length;
  }

  const centralSize = centralChunks.reduce((acc, b) => acc + b.length, 0);
  const endRecord = Buffer.alloc(22);
  endRecord.writeUInt32LE(0x06054b50, 0);
  endRecord.writeUInt16LE(0, 4);
  endRecord.writeUInt16LE(0, 6);
  endRecord.writeUInt16LE(files.length, 8);
  endRecord.writeUInt16LE(files.length, 10);
  endRecord.writeUInt32LE(centralSize, 12);
  endRecord.writeUInt32LE(offset, 16);
  endRecord.writeUInt16LE(0, 20);

  return Buffer.concat([...localChunks, ...centralChunks, endRecord]);
}

function createShortLivedDownloadToken(db, { userId, organizationId, releaseId, licenseId = null, ttlMinutes = 15 }) {
  const rawToken = generateToken(24);
  const id = generateId("dlt");
  const expiresAt = new Date(Date.now() + ttlMinutes * 60_000).toISOString();
  db.prepare(`
    INSERT INTO download_tokens (id, token_hash, user_id, organization_id, release_id, license_id, expires_at, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `).run(id, sha256(rawToken), userId, organizationId, releaseId, licenseId, expiresAt, nowIso());
  return { id, token: rawToken, expiresAt };
}

function buildSelfHostedDeploymentBundle({ release, license }) {
  const { publicKey } = getLicenseKeyPair();
  const dockerImage = release ? release.docker_image : "ghcr.io/suryathe44/archoncorex:v2.1.1";
  const version = release ? release.version : "v2.1.1";

  const dockerCompose = [
    "services:",
    "  archoncorex:",
    `    image: ${dockerImage}`,
    "    container_name: archoncorex-gateway",
    "    restart: unless-stopped",
    "    ports:",
    '      - "127.0.0.1:8000:8000"',
    "    env_file:",
    "      - .env",
    "    volumes:",
    "      - ./data:/app/data",
    "      - ./policies:/app/policies:ro",
    "      - ./license:/app/license:ro",
    "    healthcheck:",
    '      test: ["CMD", "python", "-c", "import urllib.request; urllib.request.urlopen(\'http://127.0.0.1:8000/health\')"]',
    "      interval: 30s",
    "      timeout: 5s",
    "      retries: 3",
    ""
  ].join("\n");

  const envTemplate = [
    "# ArchonCoreX Self-Hosted Enterprise Configuration",
    "ARCHON_REQUIRE_AUTH=true",
    "ARCHON_DASHBOARD_ENABLED=true",
    "ARCHON_MASTER_KEY=REPLACE_WITH_32_CHAR_RANDOM_SECRET",
    "ARCHON_BOOTSTRAP_TOKEN=REPLACE_WITH_BOOTSTRAP_TOKEN",
    "ARCHON_LICENSE_PATH=/app/license/archoncorex.lic",
    "ARCHON_LICENSE_PUBLIC_KEY_PATH=/app/license/public_key.pem",
    "ARCHON_DATA_ROUTING_MODE=local_only",
    ""
  ].join("\n");

  const installMd = [
    `# ArchonCoreX Self-Hosted Enterprise Package (${version})`,
    "",
    "## Prerequisites",
    "- Docker Engine 24+ & Docker Compose v2",
    "",
    "## Installation",
    "1. Copy `.env.template` to `.env` and set strong random values for `ARCHON_MASTER_KEY` and `ARCHON_BOOTSTRAP_TOKEN`.",
    "2. Verify `license/archoncorex.lic` and `license/public_key.pem` are present.",
    "3. Start the container:",
    "   ```bash",
    "   docker compose up -d",
    "   ```",
    "4. Verify health:",
    "   ```bash",
    "   curl http://127.0.0.1:8000/health",
    "   ```",
    "",
    "## Offline Licence Activation",
    "This package includes your Ed25519-signed `license/archoncorex.lic` and `license/public_key.pem`.",
    "No outbound internet access is required for offline signature verification.",
    ""
  ].join("\n");

  const backupMd = [
    `# Backup, Upgrade & Rollback Guide (${version})`,
    "",
    "## Backup",
    "1. Stop writes or snapshot `./data` SQLite files using `sqlite3 archon.db '.backup /backup/archon.db'`.",
    "2. Store encrypted backups off-host alongside your `.env` secret vault.",
    "",
    "## Upgrade",
    "1. Download the newer release package from your DemoniX Customer Portal.",
    "2. Update the `image:` tag in `docker-compose.yml` and run `docker compose pull && docker compose up -d`.",
    "",
    "## Rollback",
    "1. Restore the previous `image:` tag in `docker-compose.yml`.",
    "2. Restore the pre-upgrade `./data` backup snapshot and run `docker compose up -d`.",
    ""
  ].join("\n");

  const signedLicFile = JSON.stringify(
    {
      payload: JSON.parse(license.payload_json),
      signature_b64: license.signature_b64,
      algorithm: "Ed25519"
    },
    null,
    2
  );

  const files = [
    { name: "docker-compose.yml", content: dockerCompose },
    { name: ".env.template", content: envTemplate },
    { name: "license/archoncorex.lic", content: signedLicFile },
    { name: "license/public_key.pem", content: publicKey },
    { name: "INSTALL.md", content: installMd },
    { name: "BACKUP_UPGRADE_ROLLBACK.md", content: backupMd }
  ];

  return buildZipBuffer(files);
}

module.exports = {
  buildZipBuffer,
  createShortLivedDownloadToken,
  buildSelfHostedDeploymentBundle
};
