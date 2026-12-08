import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { PurgeError, purgeChats } from "../data/purge.ts";

const size = (bytes: number) => `${(bytes / 1024 / 1024).toFixed(2)} MB`;

/** Strict: a mistyped `--dry-run` must not erase anything. */
function readFlags(): { dryRun: boolean; backup: boolean } {
  try {
    const { values } = parseArgs({ options: { "dry-run": { type: "boolean" }, "no-backup": { type: "boolean" } } });
    return {
      // `npm run purge-chats --dry-run`, without `--` before the flag: npm keeps the flag and only sets this variable.
      dryRun: values["dry-run"] === true || process.env.npm_config_dry_run === "true",
      backup: values["no-backup"] !== true,
    };
  } catch {
    throw new PurgeError(`Tham số không hợp lệ: ${process.argv.slice(2).join(" ")}. Chỉ dùng được --dry-run và --no-backup.`);
  }
}

function main(): void {
  const { dryRun, backup } = readFlags();
  if (existsSync(".env")) process.loadEnvFile(".env");
  const dataDir = resolve(process.env.DATA_DIR ?? "./data");
  const r = purgeChats({ dataDir, dryRun, backup });
  if (r.sessions.length === 0) {
    console.log(`Không có session đã xóa nào cần dọn trong ${dataDir}.`);
    return;
  }
  console.log(dryRun ? "Chạy thử, chưa xóa gì. Sẽ xóa hẳn:" : "Đã xóa hẳn:");
  console.log(`  Session: ${r.sessions.join(", ")}`);
  console.log(`  Số hội thoại: ${r.conversations}`);
  console.log(`  Số mục (tin nhắn, kết quả tool): ${r.entries}`);
  console.log(dryRun ? `  Dung lượng hiện tại: ${size(r.bytesBefore)}` : `  Dung lượng: ${size(r.bytesBefore)} -> ${size(r.bytesAfter)}`);
  if (r.backupDir !== undefined) {
    console.log(`Bản sao lưu: ${r.backupDir}`);
    console.log("Bản sao lưu vẫn chứa nội dung đã xóa. Kiểm tra xong, hãy xóa thư mục này nếu bạn cần xóa hẳn.");
  }
}

try {
  main();
} catch (e) {
  console.error(e instanceof PurgeError ? e.message : e);
  process.exitCode = 1;
}
