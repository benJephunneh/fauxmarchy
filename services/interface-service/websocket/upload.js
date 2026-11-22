const path = require("path");
const fs = require("fs");
const { broadcast } = require("../broadcast");

const UPLOADS_DIR = path.join(process.env.HOME || "/home/agent", "uploads");

// A tarball is the common upload here, and splitting "plugin.tar.gz" into
// "plugin.tar" + ".gz" produces "plugin.tar (2).gz", which reads like a mistake.
const COMPOUND_EXT = [".tar.gz", ".tar.zst", ".tar.bz2", ".tar.xz", ".tar.lz4"];

/**
 * Where a file of this name should land without destroying the one already
 * there. Uploading `report.pdf` twice used to leave one file — the second — with
 * no warning, so iterating on a document silently ate the version before it.
 */
function uniqueDestPath(dir, name) {
  const lower = name.toLowerCase();
  const compound = COMPOUND_EXT.find((ext) => lower.endsWith(ext));
  const ext = compound || path.extname(name);
  const stem = name.slice(0, name.length - ext.length);
  let candidate = path.join(dir, name);
  for (let n = 2; fs.existsSync(candidate); n++) {
    candidate = path.join(dir, `${stem} (${n})${ext}`);
  }
  return candidate;
}

function registerUploadWebSocket(uploadWss) {
  uploadWss.on("connection", (ws) => {
    let currentUpload = null;

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        if (!currentUpload) {
          ws.send(JSON.stringify({ type: "upload_error", error: "No upload in progress" }));
          return;
        }
        try {
          fs.appendFileSync(currentUpload.path, data);
          currentUpload.received++;
          ws.send(JSON.stringify({ type: "chunk_ack", chunk: currentUpload.received }));
        } catch (err) {
          ws.send(JSON.stringify({ type: "upload_error", error: err.message }));
          currentUpload = null;
        }
        return;
      }

      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }

      if (msg.type === "upload_start") {
        try { fs.mkdirSync(UPLOADS_DIR, { recursive: true }); } catch {}
        const safeName = path
          .basename(msg.filename || "file")
          .replace(/[^a-zA-Z0-9._-]/g, "_");
        // The name the agent is told about is the name on disk, suffix included,
        // so "the file I sent" and "the file you found" are the same string.
        const destPath = uniqueDestPath(UPLOADS_DIR, safeName);
        try { fs.writeFileSync(destPath, ""); } catch {}
        currentUpload = {
          id: msg.id,
          filename: path.basename(destPath),
          path: destPath,
          size: msg.size,
          totalChunks: msg.totalChunks,
          received: 0,
        };
        console.log(
          `[upload] Starting: ${path.basename(destPath)} (${msg.size} bytes, ${msg.totalChunks} chunks)`,
        );
      } else if (msg.type === "upload_end") {
        if (currentUpload) {
          console.log(`[upload] Complete: ${currentUpload.filename}`);
          ws.send(
            JSON.stringify({
              type: "upload_complete",
              filename: currentUpload.filename,
              path: currentUpload.path,
            }),
          );
          broadcast({
            type: "agent_log",
            content: `[upload] File received: ${currentUpload.filename} → ~/uploads/`,
          });
          currentUpload = null;
        }
      }
    });

    ws.on("close", () => {
      currentUpload = null;
    });
  });
}

module.exports = { registerUploadWebSocket, uniqueDestPath, UPLOADS_DIR };
